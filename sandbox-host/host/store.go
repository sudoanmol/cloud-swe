package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	_ "modernc.org/sqlite"
)

type state string

const (
	// Being made: nothing in it is anybody's yet, so a create that was cut short starts over.
	creating state = "creating"
	starting state = "starting"
	running  state = "running"
	stopped  state = "stopped"
	// Being deleted: gone for every caller, and finished after a restart.
	deleting state = "deleting"
)

type record struct {
	id           string
	installation string
	// Gives the sandbox its address, network device, user and folder, for as long as it exists.
	slot         int
	state        state
	createdAt    time.Time
	activeAt     time.Time
	workingUntil time.Time
	awakeUntil   time.Time
}

// Each entry upgrades the database by one version. Add to the end; never edit one that a server has run.
var migrations = []string{
	`CREATE TABLE sandboxes (
		id TEXT PRIMARY KEY,
		installation TEXT NOT NULL,
		slot INTEGER NOT NULL UNIQUE,
		state TEXT NOT NULL CHECK (state IN ('creating', 'starting', 'running', 'stopped', 'deleting')),
		created_at INTEGER NOT NULL,
		active_at INTEGER NOT NULL,
		working_until INTEGER NOT NULL,
		awake_until INTEGER NOT NULL,
		-- The headers to set, by host. Secret.
		rules TEXT NOT NULL DEFAULT '{}'
	) STRICT;
	-- An ID is never used again, so a create that arrives after its delete makes nothing.
	CREATE TABLE deleted (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL) STRICT;`,
}

// slots is how many /30 networks fit in 10.200.0.0/16. The first one is never used.
const slots = 1 << 14

type store struct{ db *sql.DB }

// openStore opens the database. Every change is on disk before the call that made it returns.
func openStore(path string) (*store, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)

	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	for ; version < len(migrations); version++ {
		if _, err := db.Exec(fmt.Sprintf("BEGIN; %s PRAGMA user_version = %d; COMMIT;", migrations[version], version+1)); err != nil {
			return nil, errors.Join(err, db.Close())
		}
	}
	return &store{db}, nil
}

const columns = "id, installation, slot, state, created_at, active_at, working_until, awake_until"

func scan(row interface{ Scan(...any) error }) (record, error) {
	var r record
	var created, active, working, awake int64
	err := row.Scan(&r.id, &r.installation, &r.slot, &r.state, &created, &active, &working, &awake)
	r.createdAt, r.activeAt = time.UnixMilli(created), time.UnixMilli(active)
	r.workingUntil, r.awakeUntil = time.UnixMilli(working), time.UnixMilli(awake)
	return r, err
}

// get returns errGone for an ID it never had, and errDeleted for one it had.
func (s *store) get(id string) (record, error) {
	r, err := scan(s.db.QueryRow("SELECT "+columns+" FROM sandboxes WHERE id = ?", id))
	if !errors.Is(err, sql.ErrNoRows) {
		return r, err
	}
	var deleted bool
	if err := s.db.QueryRow("SELECT EXISTS (SELECT 1 FROM deleted WHERE id = ?)", id).Scan(&deleted); err != nil {
		return r, err
	}
	if deleted {
		return r, errDeleted
	}
	return r, errGone
}

func (s *store) all() ([]record, error) {
	rows, err := s.db.Query("SELECT " + columns + " FROM sandboxes ORDER BY slot")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var records []record
	for rows.Next() {
		r, err := scan(rows)
		if err != nil {
			return nil, err
		}
		records = append(records, r)
	}
	return records, rows.Err()
}

// insert records a new sandbox in the lowest free slot. Creates call it one at a time.
func (s *store) insert(id, installation string, now time.Time, working time.Duration) (record, error) {
	records, err := s.all()
	if err != nil {
		return record{}, err
	}
	slot := 1
	for slices.ContainsFunc(records, func(r record) bool { return r.slot == slot }) {
		slot++
	}
	if slot >= slots {
		return record{}, errors.New("every address is in use")
	}
	until := now.Add(working)
	r := record{id, installation, slot, creating, now, now, until, until}
	_, err = s.db.Exec("INSERT INTO sandboxes ("+columns+") VALUES (?, ?, ?, ?, ?, ?, ?, ?)", r.id, r.installation, r.slot,
		r.state, now.UnixMilli(), now.UnixMilli(), until.UnixMilli(), until.UnixMilli())
	return r, err
}

// setState fails with errDeleted once a delete has begun: nothing undoes one.
func (s *store) setState(id string, to state) error {
	result, err := s.db.Exec("UPDATE sandboxes SET state = ? WHERE id = ? AND (state != 'deleting' OR ?1 = 'deleting')", to, id)
	if err != nil {
		return err
	}
	if changed, err := result.RowsAffected(); err != nil || changed == 0 {
		return errors.Join(errDeleted, err)
	}
	return nil
}

func (s *store) setWorking(id string, now, until time.Time) error {
	_, err := s.db.Exec("UPDATE sandboxes SET active_at = ?, working_until = ? WHERE id = ?", now.UnixMilli(), until.UnixMilli(), id)
	return err
}

func (s *store) setAwake(id string, now, until time.Time) error {
	_, err := s.db.Exec("UPDATE sandboxes SET active_at = ?, awake_until = ? WHERE id = ?", now.UnixMilli(), until.UnixMilli(), id)
	return err
}

func (s *store) setRules(id string, to rules) error {
	content, err := json.Marshal(to)
	if err != nil {
		return err
	}
	_, err = s.db.Exec("UPDATE sandboxes SET rules = ? WHERE id = ?", string(content), id)
	return err
}

func (s *store) allRules() (map[string]rules, error) {
	rows, err := s.db.Query("SELECT id, rules FROM sandboxes")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	all := map[string]rules{}
	for rows.Next() {
		var id, content string
		var one rules
		if err := rows.Scan(&id, &content); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(content), &one); err != nil {
			return nil, errors.New("a sandbox's rules can't be read")
		}
		all[id] = one
	}
	return all, rows.Err()
}

// atSlot returns the ID of the sandbox in a slot.
func (s *store) atSlot(slot int) (id string, err error) {
	err = s.db.QueryRow("SELECT id FROM sandboxes WHERE slot = ? AND state != 'deleting'", slot).Scan(&id)
	return id, err
}

// remove forgets a sandbox whose files are gone.
func (s *store) remove(id string) error {
	_, err := s.db.Exec("DELETE FROM sandboxes WHERE id = ?", id)
	return err
}

func (s *store) markDeleted(id string, now time.Time) error {
	_, err := s.db.Exec("INSERT OR IGNORE INTO deleted (id, deleted_at) VALUES (?, ?)", id, now.UnixMilli())
	return err
}

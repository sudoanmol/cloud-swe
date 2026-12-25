package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"slices"
	"time"

	"golang.org/x/sys/unix"
	_ "modernc.org/sqlite"
)

type state string

const (
	// Its files are being made. A create that is cut short is undone.
	creating state = "creating"
	starting state = "starting"
	running  state = "running"
	stopped  state = "stopped"
	// Being deleted: gone for every caller, and finished after a restart.
	deleting state = "deleting"
)

// An owner is whose sandbox it is: the app server's installation, and the chat there.
type owner struct{ installation, chat string }

type record struct {
	id string
	owner
	// Gives the sandbox its address, network device, user and folder, for as long as it exists.
	slot         int
	state        state
	createdAt    time.Time
	activeAt     time.Time
	workingUntil time.Time
	awakeUntil   time.Time
	// How long it stays awake after its work.
	idle time.Duration
	// The memory image its next start continues, and the one its VM started from. 0 is none: the disk alone.
	nextImage, usedImage int
	// The host kernel that wrote nextImage. Another one may not be able to read it.
	imageKernel string
	// When it was last created or started, and the memory it held when it went to sleep before that.
	startedAt time.Time
	held      int64
}

func (r record) working(now time.Time) bool { return now.Before(r.workingUntil) }

// Each entry upgrades the database by one version. Add to the end; never edit one that a server has run.
var migrations = []string{
	`CREATE TABLE sandboxes (
		id TEXT PRIMARY KEY,
		installation TEXT NOT NULL,
		-- For the log only.
		chat TEXT NOT NULL,
		slot INTEGER NOT NULL UNIQUE,
		state TEXT NOT NULL CHECK (state IN ('creating', 'starting', 'running', 'stopped', 'deleting')),
		created_at INTEGER NOT NULL,
		active_at INTEGER NOT NULL,
		working_until INTEGER NOT NULL,
		awake_until INTEGER NOT NULL,
		idle_ms INTEGER NOT NULL,
		-- Images are numbered, and a number is never used again.
		images INTEGER NOT NULL DEFAULT 0,
		next_image INTEGER NOT NULL DEFAULT 0,
		used_image INTEGER NOT NULL DEFAULT 0,
		image_kernel TEXT NOT NULL DEFAULT '',
		started_at INTEGER NOT NULL,
		held INTEGER NOT NULL DEFAULT 0,
		-- What its VM was started as when it last booted, which every image of it since continues.
		vm TEXT NOT NULL DEFAULT '',
		-- The headers to set, by host. Secret.
		rules TEXT NOT NULL DEFAULT '{}'
	) STRICT;
	-- An ID is never used again, so a create that arrives after its delete makes nothing.
	CREATE TABLE deleted (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL) STRICT;`,
}

// slots is how many /30 networks fit in 10.200.0.0/16. The first one is never used.
const slots = 1 << 14

type store struct {
	db   *sql.DB
	path string
}

// The log of changes keeps this much of the disk, which is about 2,000 changes. A disk that is full takes no other write,
// and every delete, sleep and wake begins with one. The log begins anew every 10 seconds (tend).
const logBytes = 8 << 20

// openStore opens the database. Every change is on disk before the call that made it returns. Nobody else can open it: then
// SQLite keeps its index of the log in memory, and not in a file that it makes anew at every start, also on a full disk.
func openStore(path string) (*store, error) {
	// It holds secret headers. SQLite gives the files it adds the mode of this one.
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := errors.Join(file.Chmod(0o600), file.Close()); err != nil {
		return nil, err
	}
	// The driver sorts the pragmas, and sets the journal mode after them: only then is it too late for an index file.
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=locking_mode(EXCLUSIVE)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)&_pragma=secure_delete(ON)&_journal_mode=WAL")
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
	s := &store{db, path}
	s.reserve()
	return s, nil
}

// reserve takes the space for the log. The log is never cut short, so it keeps it, also after a crash.
func (s *store) reserve() {
	log, err := os.OpenFile(s.path+"-wal", os.O_WRONLY, 0)
	if err == nil {
		var has unix.Stat_t
		err = unix.Fstat(int(log.Fd()), &has)
		if err == nil && has.Blocks*512 < logBytes {
			err = unix.Fallocate(int(log.Fd()), unix.FALLOC_FL_KEEP_SIZE, 0, logBytes)
		}
		err = errors.Join(err, log.Close())
	}
	if err != nil {
		slog.Warn("no space is kept for the database", "error", err)
	}
}

const columns = `id, installation, chat, slot, state, created_at, active_at, working_until, awake_until, idle_ms, next_image,
	used_image, image_kernel, started_at, held`

func scan(row interface{ Scan(...any) error }) (record, error) {
	var r record
	var created, active, working, awake, idle, started int64
	err := row.Scan(&r.id, &r.installation, &r.chat, &r.slot, &r.state, &created, &active, &working, &awake, &idle, &r.nextImage,
		&r.usedImage, &r.imageKernel, &started, &r.held)
	r.createdAt, r.activeAt, r.startedAt = time.UnixMilli(created), time.UnixMilli(active), time.UnixMilli(started)
	r.workingUntil, r.awakeUntil = time.UnixMilli(working), time.UnixMilli(awake)
	r.idle = time.Duration(idle) * time.Millisecond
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

// insert records a new sandbox in the lowest free slot. Creates call it one at a time. It fails with errDeleted for an ID
// that was deleted, also while the create waited for room: that must hold in the same statement.
func (s *store) insert(id string, of owner, now time.Time, working, idle time.Duration) (record, error) {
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
	at, until := now.UnixMilli(), now.Add(working)
	r, err := scan(s.db.QueryRow(`INSERT INTO sandboxes
		(id, installation, chat, slot, state, created_at, active_at, started_at, working_until, awake_until, idle_ms)
		SELECT ?1, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted WHERE id = ?1) RETURNING `+columns,
		id, of.installation, of.chat, slot, at, at, at, until.UnixMilli(), until.Add(idle).UnixMilli(), idle.Milliseconds()))
	if errors.Is(err, sql.ErrNoRows) {
		err = errDeleted
	}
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

// setWorking marks a sandbox as working, and returns it as it was at that moment. Its idle time starts after the work.
func (s *store) setWorking(id string, now, until time.Time) (record, error) {
	r, err := scan(s.db.QueryRow(`UPDATE sandboxes SET active_at = ?, working_until = ?2, awake_until = ?2 + idle_ms WHERE id = ?3
		RETURNING `+columns, now.UnixMilli(), until.UnixMilli(), id))
	if errors.Is(err, sql.ErrNoRows) {
		return s.get(id)
	}
	return r, err
}

func (s *store) setIdle(id string, now time.Time, idle time.Duration) error {
	_, err := s.db.Exec("UPDATE sandboxes SET active_at = ?, idle_ms = ?, awake_until = ? WHERE id = ?",
		now.UnixMilli(), idle.Milliseconds(), now.Add(idle).UnixMilli(), id)
	return err
}

// newImage returns a number no image of the sandbox has had.
func (s *store) newImage(id string) (number int, err error) {
	err = s.db.QueryRow("UPDATE sandboxes SET images = images + 1 WHERE id = ? RETURNING images", id).Scan(&number)
	return number, err
}

// setAsleep records that a sandbox stopped and continues from an image. That is the moment it counts as asleep. It says
// false, and changes nothing, when the sandbox is no longer to sleep: the reason must hold in the same statement.
func (s *store) setAsleep(id string, image int, kernel string, held int64, because reason, now time.Time) (bool, error) {
	result, err := s.db.Exec(`UPDATE sandboxes SET state = 'stopped', next_image = ?, image_kernel = ?, held = ?
		WHERE id = ? AND state = 'running' AND (?5 = 'asked' OR working_until <= ?6 AND (?5 = 'room' OR awake_until <= ?6))`,
		image, kernel, held, id, because, now.UnixMilli())
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	return changed == 1, err
}

// setStarting records that a stopped sandbox starts, before anything of it does. Its image counts as used from here on,
// so no crash can make it continue twice.
func (s *store) setStarting(id string, now time.Time) (record, error) {
	r, err := scan(s.db.QueryRow(`UPDATE sandboxes SET state = 'starting', used_image = next_image, next_image = 0, started_at = ?
		WHERE id = ? AND state = 'stopped' RETURNING `+columns, now.UnixMilli(), id))
	if errors.Is(err, sql.ErrNoRows) {
		err = errDeleted
	}
	return r, err
}

// setBooted records that the VM starts from its disk, not from an image, and as what.
func (s *store) setBooted(id, vm string) error {
	_, err := s.db.Exec("UPDATE sandboxes SET used_image = 0, vm = ? WHERE id = ?", vm, id)
	return err
}

func (s *store) vm(id string) (vm string, err error) {
	err = s.db.QueryRow("SELECT vm FROM sandboxes WHERE id = ?", id).Scan(&vm)
	return vm, err
}

// dropImage makes the next start of a sleeping sandbox one from its disk.
func (s *store) dropImage(id string) error {
	_, err := s.db.Exec("UPDATE sandboxes SET next_image = 0 WHERE id = ? AND state = 'stopped'", id)
	return err
}

func (s *store) setRules(id string, to rules) error {
	content, err := json.Marshal(to)
	if err != nil {
		return err
	}
	if _, err = s.db.Exec("UPDATE sandboxes SET rules = ? WHERE id = ?", string(content), id); err != nil {
		return err
	}
	return s.forget()
}

// checkpoint moves what is in the log to the database, so that the next change begins the log anew. SQLite does it by itself
// only after some kinds of changes.
func (s *store) checkpoint() error {
	_, err := s.db.Exec("PRAGMA wal_checkpoint(PASSIVE)")
	return err
}

// forget removes what was overwritten or deleted from the log of changes too, where old rules would stay for long. It writes
// zeros over the log and leaves it its space, which a sandbox could take on a full disk before the next change needs it.
func (s *store) forget() error {
	ctx := context.Background()
	// There is only one connection, so nobody writes to the log meanwhile.
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	// After this everything in the log is in the database too, and the next change begins the log anew.
	var busy, changes, moved int
	if err := conn.QueryRowContext(ctx, "PRAGMA wal_checkpoint(RESTART)").Scan(&busy, &changes, &moved); err != nil {
		return err
	}
	if busy != 0 || moved != changes {
		return errors.New("the log of changes is still needed")
	}
	log, err := os.OpenFile(s.path+"-wal", os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	size, err := log.Seek(0, io.SeekEnd)
	if err == nil {
		err = wipe(log, size)
	}
	return errors.Join(err, log.Close())
}

// wipe writes zeros over the log, its header first. Without that nothing in it counts. After a power cut the disk could
// otherwise have only the beginning of the log, and SQLite would put these old changes over the newer ones.
func wipe(log interface {
	io.WriterAt
	Sync() error
}, size int64) error {
	const header = 32
	for _, part := range [][2]int64{{0, header}, {header, size}} {
		if _, err := log.WriteAt(make([]byte, max(0, part[1]-part[0])), part[0]); err != nil {
			return err
		}
		if err := log.Sync(); err != nil {
			return err
		}
	}
	return nil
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
	if _, err := s.db.Exec("DELETE FROM sandboxes WHERE id = ?", id); err != nil {
		return err
	}
	return s.forget()
}

// deleteUnused begins the delete of a sleeping sandbox that wasn't used since, and says whether it did.
func (s *store) deleteUnused(id string, since, now time.Time) (bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	result, err := tx.Exec("UPDATE sandboxes SET state = 'deleting' WHERE id = ? AND state = 'stopped' AND active_at = ?", id, since.UnixMilli())
	if err != nil {
		return false, err
	}
	if changed, err := result.RowsAffected(); err != nil || changed == 0 {
		return false, err
	}
	if _, err := tx.Exec("INSERT OR IGNORE INTO deleted (id, deleted_at) VALUES (?, ?)", id, now.UnixMilli()); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

func (s *store) markDeleted(id string, now time.Time) error {
	_, err := s.db.Exec("INSERT OR IGNORE INTO deleted (id, deleted_at) VALUES (?, ?)", id, now.UnixMilli())
	return err
}

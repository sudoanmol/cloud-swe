package main

import "time"

const (
	keepAsleep = 30 * 24 * time.Hour
	// With less than this part of the disk free, sleeping sandboxes lose their memory images, and then themselves. On a small
	// disk that begins earlier: while there is still room for a sandbox to fall asleep (checkDisk).
	keepFree = 0.15
)

// clean deletes what nobody has used for long, and more while the disk is nearly full. It never touches a sandbox that is
// awake.
func (h *host) clean(now time.Time) error {
	for {
		records, err := h.store.all()
		if err != nil {
			return err
		}
		disk, err := diskSpace(h.config.data)
		if err != nil {
			return err
		}
		r, drop := nextToClean(records, now, h.config.nearlyFull(disk))
		switch drop {
		case nothing:
			return nil
		case itsImage:
			err = h.dropImage(r.id)
		case itself:
			err = h.deleteUnused(r)
		}
		h.logged("cleaning: drop "+string(drop), r.id, err)
		if err != nil {
			return err
		}
	}
}

func (c config) nearlyFull(disk space) bool {
	return disk.free < max(int64(keepFree*float64(disk.total)), 2*c.memoryMB<<20+diskReserve)
}

// checkDisk says whether there is room for this much, beside what the sandboxes that are awake may still write. A disk that
// fills up fails the writes of all of them.
func (h *host) checkDisk(size int64) error {
	disk, err := diskSpace(h.config.data)
	if err == nil && disk.free < size+diskReserve {
		err = errNoDisk
	}
	return err
}

type leftover string

const (
	nothing  leftover = "nothing"
	itsImage leftover = "image"
	itself   leftover = "sandbox"
)

// nextToClean picks the sandbox that was used longest ago, and what to drop of it. Images go first: losing one costs only
// the programs that ran. One whose time awake isn't over stays: its VM died, or made room, in the middle of its work.
func nextToClean(records []record, now time.Time, nearlyFull bool) (record, leftover) {
	var oldest, oldestWithImage *record
	for _, r := range records {
		if r.state != stopped {
			continue
		}
		if now.After(r.awakeUntil) && (oldest == nil || r.activeAt.Before(oldest.activeAt)) {
			oldest = &r
		}
		if r.nextImage != 0 && (oldestWithImage == nil || r.activeAt.Before(oldestWithImage.activeAt)) {
			oldestWithImage = &r
		}
	}
	switch {
	case oldest != nil && now.Sub(oldest.activeAt) > keepAsleep:
		return *oldest, itself
	case !nearlyFull:
		return record{}, nothing
	case oldestWithImage != nil:
		return *oldestWithImage, itsImage
	case oldest != nil:
		return *oldest, itself
	}
	return record{}, nothing
}

func (h *host) dropImage(id string) error {
	b := h.box(id)
	b.changing <- struct{}{}
	defer b.release()
	r, err := h.visible(id)
	if err != nil || r.state != stopped {
		return err
	}
	if err := h.store.dropImage(id); err != nil {
		return err
	}
	p := h.config.place(r.slot)
	if p.hasVM() {
		// It didn't end in time, and may still read an image. settleAgain ends it, and deletes them all.
		return nil
	}
	return p.tidy()
}

// deleteUnused deletes a sandbox unless somebody has used it since it was picked.
func (h *host) deleteUnused(r record) error {
	b := h.box(r.id)
	b.changing <- struct{}{}
	defer b.release()
	if gone, err := h.store.deleteUnused(r.id, r.activeAt, time.Now()); err != nil || !gone {
		return err
	}
	return h.erase(b, r)
}

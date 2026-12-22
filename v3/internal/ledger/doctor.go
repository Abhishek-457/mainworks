package ledger

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// DoctorMarker is the safe cross-host Factory Doctor dedup record: a hash of
// the private incident key, the work item and epoch it binds to, the linked
// repair, the repair state already verified and the time until which the
// incident is waited on. It never carries a reason, summary or verdict text.
// A marker only speaks for the work item it was recorded on: a sibling's
// marker never suppresses another item or another epoch.
type DoctorMarker struct {
	Until   time.Time
	Task    int64
	Repair  int64
	Epoch   int64
	Checked string
	Found   bool
}

// Binds reports whether the marker was recorded for this exact work item
// and epoch. It stays true after Until expires: a stale bound marker still
// tells a competing loop what was already decided, so an unchanged
// escalation never buys a second paid call.
func (m DoctorMarker) Binds(task, epoch int64) bool {
	return m.Found && m.Task == task && m.Epoch == epoch
}

// DoctorSeen records the marker for one incident on its primary work item.
// It is supervision bookkeeping: the work record never changes. The newest
// marker for an incident replaces an older one at the same epoch.
func (s *Store) DoctorSeen(ctx context.Context, work int64, code string, m DoctorMarker) error {
	if code == "" || work == 0 || strings.ContainsAny(code+m.Checked, " \t\n") {
		return errors.New("invalid doctor marker")
	}
	detail := fmt.Sprintf("incident %s epoch %d", code, m.Epoch)
	if m.Repair != 0 {
		detail += fmt.Sprintf(" repair %d", m.Repair)
	}
	if m.Checked != "" {
		detail += " checked " + m.Checked
	}
	detail += fmt.Sprintf(" until %d", m.Until.Unix())
	_, err := s.db.Exec(ctx, `INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch)
 SELECT id,clock_timestamp(),'Factory Doctor','doctor '||$3::text,body->>'stage',$4::text,$5::bigint
 FROM mw3_work WHERE project=$1 AND id=$2
 ON CONFLICT (work_id,epoch,action) DO UPDATE SET at=excluded.at,detail=excluded.detail`, s.project, work, code, detail, m.Epoch)

	return err
}

// DoctorEscalate is the authorized escalation path for incidents the
// other verdict paths cannot serve: it records one visible 'escalated'
// event from the Factory Doctor on the work item at its exact epoch, so
// the Lead and the operator are told and every UI view sees the signal.
// It never mutates the work record, its lease, its stage or any gate, and
// the detail carries only the safe incident code and stage, never private
// evidence. A changed epoch refuses; an existing escalation is kept.
func (s *Store) DoctorEscalate(ctx context.Context, seen Work, code string) error {
	if code == "" || strings.ContainsAny(code, " \t\n") {
		return errors.New("invalid doctor incident code")
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var w Work
		err := tx.QueryRow(ctx, "SELECT body FROM mw3_work WHERE project=$1 AND id=$2 FOR UPDATE", s.project, seen.ID).Scan(&w)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrBusy
		}
		if err != nil {
			return err
		}
		if w.Epoch != seen.Epoch {
			return ErrStale
		}
		detail := fmt.Sprintf("Factory Doctor incident %s asks for operator review at %s.", code, w.Stage)
		_, err = tx.Exec(ctx, `INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch)
 SELECT $1,clock_timestamp(),'Factory Doctor','escalated',$2,$3,$4 ON CONFLICT (work_id,epoch,action) DO NOTHING`, seen.ID, w.Stage, detail, w.Epoch)
		return err
	})
}

// DoctorLast returns the newest marker recorded for an incident code,
// with the work item it was recorded on.
func (s *Store) DoctorLast(ctx context.Context, code string) (DoctorMarker, error) {
	var m DoctorMarker
	var detail string
	var task int64
	err := s.db.QueryRow(ctx, `SELECT e.work_id,e.detail FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.action='doctor '||$2::text ORDER BY e.at DESC,e.id DESC LIMIT 1`, s.project, code).Scan(&task, &detail)
	if errors.Is(err, pgx.ErrNoRows) {
		return m, nil
	}
	if err != nil {
		return m, err
	}
	f := strings.Fields(detail)
	for i := 0; i+1 < len(f); i += 2 {
		var n int64
		switch f[i] {
		case "epoch":
			n, err = strconv.ParseInt(f[i+1], 10, 64)
			m.Epoch = n
		case "repair":
			n, err = strconv.ParseInt(f[i+1], 10, 64)
			m.Repair = n
		case "checked":
			m.Checked = f[i+1]
		case "until":
			n, err = strconv.ParseInt(f[i+1], 10, 64)
			m.Until = time.Unix(n, 0)
		}
		if err != nil {
			return DoctorMarker{}, err
		}
	}
	m.Task = task
	m.Found = !m.Until.IsZero()
	return m, nil
}

// DoctorResumes counts the verified resumes recorded for an incident code
// across every work item and epoch. A resume consumes its remediation, so
// this bounds park, resume and fail loops on any host.
func (s *Store) DoctorResumes(ctx context.Context, code string) (int, error) {
	var n int
	err := s.db.QueryRow(ctx, `SELECT count(*) FROM mw3_events e JOIN mw3_work w ON w.id=e.work_id
 WHERE w.project=$1 AND e.action='doctor '||$2::text AND e.detail LIKE '% checked used-%'`, s.project, code).Scan(&n)
	return n, err
}

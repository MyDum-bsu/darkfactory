package runtime

import (
	"context"
	"crypto/rand"
	"df3/internal/book"
	"df3/internal/fault"
	"df3/internal/strict"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// A private Unix listener lives for exactly one terminal. A rejected submission
// leaves it open so the agent can correct the error within the same lease.
type Submission struct {
	Command, Run, SHA, Evidence, Verdict, Finding, Dir string
	Steps                                              []Step
}
type response struct {
	OK      bool
	Message string
	Context *Job
}

func ParseSteps(raw []byte) ([]Step, error) {
	var steps []Step
	if strict.Decode(raw, &steps) != nil {
		var wrapped struct{ Steps []Step }
		if strict.Decode(raw, &wrapped) != nil || wrapped.Steps == nil {
			return nil, fault.New("PLAN_FORMAT", "Expected a JSON array of steps or an object with Steps. Model is a seat object from df3 context")
		}
		steps = wrapped.Steps
	}
	return steps, nil
}

func (j Job) ValidatePlan(steps []Step) error {
	if len(steps) == 0 || len(steps) > 64 {
		return fault.New("PLAN_SIZE", "Provide between one and 64 steps")
	}
	for i := range steps {
		s := &steps[i]
		if s.Model == (Seat{}) && len(j.Pool) > 0 {
			s.Model = j.Pool[0]
		}
		if !s.Model.Eligible("worker") || !slices.Contains(j.Pool, s.Model) {
			return fault.New("PLAN_MODEL", fmt.Sprintf("Step %d must use a worker seat from Pool", i))
		}
		if s.Priority < 1 || s.Priority > 5 || !book.Clean(s.Title) || !ModelsAllowed(s.Title+" "+s.Exception) || book.Sensitive(s.Exception) {
			return fault.New("PLAN_FIELDS", fmt.Sprintf("Step %d needs a clean title, permitted model and priority 1 to 5", i))
		}
		if _, err := PlanEffort(*s); err != nil {
			return fault.New("PLAN_STACK", fmt.Sprintf("Step %d needs a stack and brownfield, bluefield or greenfield. New services require go, rust, react19 or an approved ML_DSP_EXCEPTION", i))
		}
		seen := map[int]bool{}
		for _, d := range s.Deps {
			if d < 0 || d >= i || seen[d] {
				return fault.New("PLAN_DAG", fmt.Sprintf("Step %d dependencies must be distinct earlier zero-based indexes", i))
			}
			seen[d] = true
		}
	}
	return nil
}

func (j Job) validate(v Submission) (Result, error) {
	r := Result{ID: j.ID, SHA: j.SHA}
	if v.Run != j.ID || j.Tree != v.Dir {
		return Result{}, fault.New("RUN_BINDING", "Use the current run ID and run df3 from its worktree root")
	}
	switch {
	case v.Command == "verdict" && v.Verdict == "LIMIT":
		r.Verdict = "LIMIT"
	case v.Command == "plan" && j.Role == "teamlead":
		if err := j.ValidatePlan(v.Steps); err != nil {
			return Result{}, err
		}
		r.Verdict = "DONE"
		r.Steps = v.Steps
	case v.Command == "submit" && j.Role == "worker":
		r.Evidence = fault.Summary(v.Evidence, 1800)
		if r.Evidence == "" || !ModelsAllowed(r.Evidence) {
			return Result{}, fault.New("SUBMIT_EVIDENCE", "Provide a short --evidence summary of commands and results without private data")
		}
		r.Verdict = "DONE"
		r.SHA = v.SHA
	case v.Command == "verdict" && (j.Role == "critic" || j.Role == "arbiter"):
		switch v.Verdict {
		case "APPROVE", "DEADLOCK":
		case "REQUEST_CHANGES":
			r.Finding = fault.Summary(v.Finding, 2400)
			if !ModelsAllowed(r.Finding) || !strings.HasPrefix(r.Finding, "P0 ") && !strings.HasPrefix(r.Finding, "P1 ") {
				return Result{}, fault.New("REVIEW_FINDING", "Give a concrete --finding beginning with P0 or P1 followed by a space")
			}
		default:
			return Result{}, fault.New("REVIEW_VALUE", "Use APPROVE, REQUEST_CHANGES, DEADLOCK or LIMIT")
		}
		r.Verdict = v.Verdict
	default:
		return Result{}, fault.New("ROLE_MISMATCH", "This command is not assigned to your role. Use df3 context")
	}
	warning, err := j.CheckHead(r.SHA)
	r.Warning = warning
	return r, err
}

func Send(ctx context.Context, v Submission, w io.Writer) error {
	socket := os.Getenv("DF3_RUN_RECEIPT")
	if !filepath.IsAbs(socket) || v.Run == "" || v.Run != os.Getenv("DF3_RUN_ID") {
		return fault.New("RUN_ENV", "Use --run with the assigned ID from a live df3 terminal. Keep DF3_RUN_ID and DF3_RUN_RECEIPT in the shell environment")
	}
	dir, err := os.Getwd()
	if err != nil {
		return fault.New("RUN_CWD", "Return to the assigned worktree")
	}
	v.Dir = dir
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", socket)
	if err != nil {
		return fault.New("RUN_CLOSED", "Receipt expired, already accepted or controller disconnected")
	}
	defer conn.Close()
	end, _ := ctx.Deadline()
	_ = conn.SetDeadline(end)
	if json.NewEncoder(conn).Encode(v) != nil {
		return fault.New("RUN_SEND", "Controller connection failed")
	}
	var reply response
	if json.NewDecoder(io.LimitReader(conn, 8<<20)).Decode(&reply) != nil {
		return fault.New("RUN_ACK", "Controller did not acknowledge the submission. Check df3 status")
	}
	if !reply.OK {
		return fault.New("REJECTED", reply.Message)
	}
	if reply.Context != nil {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(reply.Context)
	}
	_, err = fmt.Fprintln(w, reply.Message)
	return err
}

type mailbox struct {
	*net.UnixListener
	accepted chan Result
	done     chan struct{}
	once     sync.Once
}

func openMailbox(ctx context.Context, root, path string, t ticket) (*mailbox, error) {
	socket := filepath.Join(root, rand.Text()+".sock")
	if len(socket) > 106 {
		return nil, fault.New("SOCKET_PATH", "Use a shorter terminalroot path for the local Unix socket")
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		return nil, fault.New("SOCKET_OPEN", "Check terminalroot ownership, permissions and mount type")
	}
	if err = os.Chmod(socket, 0600); err != nil {
		l.Close()
		return nil, err
	}
	m := &mailbox{UnixListener: l, accepted: make(chan Result, 1), done: make(chan struct{})}
	go m.listen(ctx, t, path)
	return m, nil
}
func (m *mailbox) stop() { m.once.Do(func() { _ = m.Close(); <-m.done }) }
func (m *mailbox) listen(ctx context.Context, t ticket, path string) {
	defer close(m.done)
	defer m.Close()
	stop := context.AfterFunc(ctx, func() { _ = m.Close() })
	defer stop()
	for {
		conn, err := m.AcceptUnix()
		if err != nil {
			return
		}
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		var v Submission
		var result Result
		var reply response
		if err = json.NewDecoder(io.LimitReader(conn, 2<<20)).Decode(&v); err != nil {
			err = fault.New("RUN_FORMAT", "Malformed or oversized submission")
		} else if v.Command == "context" && v.Run == t.Job.ID && v.Dir == t.Job.Tree {
			brief := t.Job
			brief.Tree = "."
			brief.Diff = ""
			if brief.Role == "critic" || brief.Role == "arbiter" {
				brief.Pool = nil
				brief.Feedback = ""
				brief.Seat = Seat{}
			}
			reply.Context = &brief
		} else {
			result, err = t.Job.validate(v)
			if err == nil && ctx.Err() == nil {
				result.Nonce = t.Nonce
				data, _ := json.Marshal(result)
				err = Atomic(path+".pending", data)
			}
		}
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		reply.OK = err == nil
		reply.Message = "df3 accepted " + t.Job.Task + " " + result.Verdict
		if err != nil {
			reply.Message = fault.Text(err, "RECEIPT_STORAGE · Check the private controller spool")
		}
		_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		_ = json.NewEncoder(conn).Encode(reply)
		conn.Close()
		if err == nil && reply.Context == nil {
			m.accepted <- result
			return
		}
	}
}

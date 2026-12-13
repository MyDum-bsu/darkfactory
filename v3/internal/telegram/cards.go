package telegram

import (
	"crypto/sha256"
	"df3/internal/book"
	"df3/internal/fault"
	"fmt"
	"maps"
	"slices"
	"strings"
)

func (c Config) cockpit(s book.State) Post {
	type counts struct{ run, wait, held, intake int }
	byProject := map[string]*counts{}
	for id := range s.Projects {
		if c.allows(id) {
			byProject[id] = &counts{}
		}
	}
	for _, r := range s.Requests {
		if v := byProject[r.Project]; v != nil && r.Status == "intake" {
			v.intake++
		}
	}
	for _, t := range s.Tasks {
		if v := byProject[t.Project]; v != nil {
			switch t.Status {
			case "done", "stopped", "failed":
			case "waiting_owner", "blocked":
				v.held++
			case "queued", "waiting_deps", "waiting_quota", "rework":
				v.wait++
			default:
				v.run++
			}
		}
	}
	var rows []string
	for _, id := range slices.Sorted(maps.Keys(byProject)) {
		v := byProject[id]
		row := fmt.Sprintf("[%s] В работе %d · очередь %d · пауза %d", id, v.run, v.wait+v.intake, v.held)
		rows = append(rows, row)
	}
	if len(rows) == 0 {
		return Post{}
	}
	var queue book.Queue
	for _, q := range s.Queues {
		if q.At > queue.At {
			queue = q
		}
	}
	if queue.Killed {
		rows = append(rows, "Диспетчер остановлен")
	}
	if queue.Slots > 0 {
		rows = append(rows, fmt.Sprintf("Слоты %d", queue.Slots))
	}
	var quota []string
	for _, id := range slices.Sorted(maps.Keys(queue.Quota)) {
		quota = append(quota, fmt.Sprintf("%s %d%%", id, queue.Quota[id]))
	}
	if len(quota) > 0 {
		rows = append(rows, "Остаток · "+strings.Join(quota, " · "))
	}
	text := strings.Join(rows, "\n")
	return Post{Fact: fmt.Sprintf("cockpit:%x", sha256.Sum256([]byte(text))), Topic: c.Cockpit, Text: text}
}

// Only the independent check for this exact candidate can supply a preview.
// An agent's self-reported evidence cannot become a signed-off preview link.
func preview(s book.State, task, sha string) string {
	var latest book.Run
	for _, r := range s.Runs {
		f := s.Checks[r.ID]
		if r.Role == "check" && r.Task == task && r.SHA == sha && r.End > latest.End && r.Status == "ok" && f.Path == "L3" && f.SHA == sha && f.Passed > 0 && f.Failed == 0 && f.Exit == 0 && strings.HasPrefix(r.Error, "L3 · ") {
			latest = r
		}
	}
	if msg := fault.Summary(latest.Error, 1800); msg != "" {
		return "\n" + msg
	}
	return ""
}
func (c Config) shipped(s book.State, p book.Proof) Post {
	t := s.Tasks[p.Task]
	title := t.Title
	if r := s.Requests[t.Request]; r.Title != "" && t.Role == "release" {
		title = r.Title
	}
	if title = fault.Summary(title, 145); title == "" {
		title = p.Task
	}
	text := fmt.Sprintf("[%s] %s\n%s · L1 × %d · L2 принято · CI и smoke пройдены\nВыпуск подтверждён в книге", t.Project, title, p.SHA[:7], p.Files)
	if base := c.CommitBases[t.Project]; base != "" {
		text += "\n" + strings.TrimRight(base, "/") + "/" + p.SHA
	}
	return Post{Fact: "proof:" + p.ID, Topic: c.Shipped, Text: text + preview(s, p.Task, p.SHA)}
}

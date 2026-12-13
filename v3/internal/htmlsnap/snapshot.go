package htmlsnap

import (
	"df3/internal/book"
	"df3/internal/diagnostics"
	"df3/internal/release"
	"df3/internal/scheduler"
	"df3/internal/telemetry"
	"html/template"
	"io"
	"regexp"
	"sync"
)

var unsafeText = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?i)(//|[a-z][a-z0-9+.-]*:|www\.|\b[\w-]+\.[a-z]{2,}\b|\b[\w-]{32,}|token|secret|@|/home/)`)
})

func Safe(v string) string {
	if book.Sensitive(v) || unsafeText().MatchString(v) {
		return "Скрыто"
	}
	return v
}

var doc = sync.OnceValue(func() *template.Template {
	return template.Must(template.New("snapshot").Funcs(template.FuncMap{"safe": Safe}).Parse(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Срез · Darkfactory</title><body><h1>Darkfactory · Срез</h1><h2>Машины</h2>{{range $id,$s:=.Hosts}}<p>{{safe $id}} · {{if $s}}{{printf "%.1f" $s.CPU}}% · {{$s.Free}} МиБ{{else}}Нет замера{{end}}</p>{{end}}<h2>Очередь</h2>{{range .Rows}}<p>{{.Rank}} · {{safe .ID}} · P{{.Priority}}</p>{{end}}<h2>Активные задачи</h2>{{range .Tasks}}{{if ne .Status "done"}}<p>{{safe .ID}} · {{safe .Title}}{{range .Deps}} ← {{safe .}}{{end}}</p>{{end}}{{end}}<h2>Подтверждённые выпуски</h2>{{range .Verified}}<p>{{.}} · Выпуск подтверждён в книге</p>{{end}}<h2>Диагностика · сутки</h2>{{with .D}}Работа {{.Work}} мс · Проверка {{.Check}} мс · Вместе {{.Both}} мс · Переделка {{.Rework}} мс · Ожидание {{.Wait}} мс{{end}}</body></html>`))
})

func Render(w io.Writer, s book.State, at int64) error {
	var verified []string
	for _, p := range s.Proofs {
		if release.Verified(s, p) {
			verified = append(verified, p.SHA[:7])
		}
	}
	return doc().Execute(w, map[string]any{"Hosts": telemetry.Latest(s, at), "Tasks": s.Tasks, "Rows": scheduler.Rank(s, scheduler.Limits{}), "Verified": verified, "D": diagnostics.Window(s, at-86400000, at)})
}

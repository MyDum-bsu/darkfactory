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
	"slices"
	"sync"
	"time"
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

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"

var doc = sync.OnceValue(func() *template.Template {
	return template.Must(template.New("snapshot").Funcs(template.FuncMap{"safe": Safe, "span": func(n int64) string { return (time.Duration(n) * time.Millisecond).Round(time.Second).String() }}).Parse(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="` + CSP + `"><title>Срез · Darkfactory</title>
<style>body{margin:0 auto;max-width:54rem;padding:1rem;font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;background:#eeefed;color:#18201d;overflow-wrap:anywhere}section{border-radius:.7rem;padding:1rem;background:#fff;box-shadow:0 1px 3px #15171925}main{display:grid;gap:1rem;margin:1rem 0;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))}p{border-top:1px solid #dde0dc;padding:.65rem 0;margin:0}b{color:#136643}h1{font-size:1.4rem;margin-bottom:.2rem}h2{font-size:1.1rem;margin:0 0 .7rem}small{color:#434b4b}section:last-child{grid-column:1/-1}body{color-scheme:light dark;background:light-dark(#eeefed,#16171a);color:light-dark(#18201d,#f2f2ee)}section{background:light-dark(#fff,#23262a)}p{border-color:light-dark(#dde0dc,#414246)}b{color:light-dark(#136643,#8cd3ac)}small{color:light-dark(#434b4b,#bbc2c7)}</style></head><body>
<h1>Darkfactory · Срез</h1><small>{{.Stamp}} UTC · только чтение</small><main><section><h2>Машины</h2>{{range $id,$s:=.Hosts}}<p><b>{{safe $id}}</b> · {{if $s}}ЦП {{printf "%.1f" $s.CPU}}%<br>Свободно {{$s.Free}} МиБ · диск {{printf "%.1f" $s.Disk}}%{{else}}Нет замера{{end}}</p>{{else}}Нет замеров{{end}}</section>
<section><h2>Очередь</h2>{{range .Rows}}{{if .Rank}}<p>{{.Rank}} · {{safe .ID}} · P{{.Priority}}{{if .Recovery}} · Восстановление{{end}}{{if .Boost}} · Поднята для {{safe .Boost}}{{end}}</p>{{end}}{{else}}Нет кандидатов{{end}}</section>
<section><h2>Активные задачи</h2>{{range .Tasks}}{{if and (ne .Status "done") (ne .Status "stopped")}}<p><b>{{safe .ID}}</b> · {{safe .Title}}{{range .Deps}} ← {{safe .}}{{end}}</p>{{end}}{{end}}</section>
<section><h2>Подтверждённые выпуски</h2>{{range .Verified}}<p><b>{{.}}</b> · Выпуск подтверждён в книге</p>{{else}}Нет выпусков{{end}}</section>
<section><h2>Диагностика · сутки</h2>{{with .D}}Работа {{span .Work}} · Проверка {{span .Check}} · Вместе {{span .Both}} · Переделка {{span .Rework}} · Ожидание {{span .Wait}}<p>Лимиты {{.Limits}} · Остановки {{.Stops}} · Отклонения {{.Deviations}}</p>{{end}}</section></main></body></html>`))
})

func Render(w io.Writer, s book.State, at int64) error {
	var verified []string
	for _, p := range s.Proofs {
		if release.Verified(s, p) {
			verified = append(verified, p.SHA[:7])
		}
	}
	slices.Sort(verified)
	return doc().Execute(w, map[string]any{"Stamp": time.UnixMilli(at).UTC().Format("02.01.2006 · 15:04"), "Hosts": telemetry.Latest(s, at), "Tasks": s.Tasks, "Rows": scheduler.Rank(s, scheduler.Limits{}), "Verified": verified, "D": diagnostics.Window(s, at-86400000, at)})
}

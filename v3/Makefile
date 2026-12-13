GO ?= go
NPM ?= npm
.PHONY: build deps frontend check demo smoke docker-smoke

deps:
	cd web && $(NPM) ci --ignore-scripts
	$(GO) mod download

frontend:
	cd web && $(NPM) run build

build: frontend
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags='-s -w' -o bin/df3 ./cmd/df3
	chmod 0755 bin/df3

check: build
	$(GO) vet ./...
	$(GO) test -race -count=1 ./...
	cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && $(NPM) test && $(NPM) run e2e
	$(MAKE) smoke

smoke:
	node web/checks/smoke.mjs
	node web/checks/meter.mjs

docker-smoke:
	node web/checks/docker.mjs

demo: build
	bin/df3 serve --demo

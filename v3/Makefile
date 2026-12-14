GO ?= go
NPM ?= npm
.PHONY: build deps frontend check demo smoke docker-smoke herdr-smoke

deps:
	cd web && $(NPM) ci --ignore-scripts
	$(GO) mod download

frontend:
	cd web && $(NPM) run build
	touch web/dist/.gitkeep

build: frontend
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags='-s -w' -o bin/df3 ./cmd/df3
	chmod 0755 bin/df3

check: build
	$(GO) vet ./...
	$(GO) test -race -count=1 ./...
	cd web && npx --no-install tsc --noEmit && node --test checks/*.test.mjs && $(NPM) test && $(NPM) run e2e
	$(MAKE) smoke

smoke:
	node web/tests/smoke.mjs
	node web/tests/meter.mjs

docker-smoke:
	node web/tests/docker.mjs

herdr-smoke:
	$(GO) test -race -count=1 -tags=herdr -run '^TestLiveInteractiveCore$$' -v ./internal/runtime

demo: build
	bin/df3 serve --demo

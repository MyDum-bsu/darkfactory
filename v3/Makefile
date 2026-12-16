GO ?= go
NPM ?= npm
PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
.PHONY: build install deps frontend check demo smoke docker-smoke herdr-smoke

deps:
	cd web && $(NPM) ci --ignore-scripts
	$(GO) mod download

frontend:
	cd web && $(NPM) run build
	touch web/dist/.gitkeep

build: frontend
	mkdir -p bin
	tmp="$$(mktemp bin/dfc.tmp.XXXXXX)"; trap 'rm -f "$$tmp"' EXIT; \
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags='-s -w' -o "$$tmp" ./cmd/df3 && \
	chmod 0755 "$$tmp" && \
	mv -f "$$tmp" bin/dfc
	tmplink="$$(mktemp bin/df3.tmp.XXXXXX)"; trap 'rm -f "$$tmplink"' EXIT; \
	ln -sf dfc "$$tmplink" && \
	mv -Tf "$$tmplink" bin/df3

install: build
	mkdir -p "$(BINDIR)"
	tmp="$$(mktemp "$(BINDIR)/dfc.new.XXXXXX")"; trap 'rm -f "$$tmp"' EXIT; \
	cp bin/dfc "$$tmp" && \
	chmod 0755 "$$tmp" && \
	mv -f "$$tmp" "$(BINDIR)/dfc"
	tmplink="$$(mktemp "$(BINDIR)/df3.new.XXXXXX")"; trap 'rm -f "$$tmplink"' EXIT; \
	ln -sf dfc "$$tmplink" && \
	mv -Tf "$$tmplink" "$(BINDIR)/df3"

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
	bin/dfc serve --demo

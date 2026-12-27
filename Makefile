# SPDX-FileCopyrightText: TimsExperiments
# SPDX-License-Identifier: AGPL-3.0-or-later
.PHONY: help bootstrap install build run test check format css e2e rehearse docs hooks

PORT ?= 26400

# Tools from `make bootstrap` come first.
export PATH := $(CURDIR)/.cache/tools/bin:$(PATH)
# macOS make 3.81 ignores that PATH when it starts a command directly, so recipes name Bun by its path.
BUN := $(firstword $(wildcard .cache/tools/bin/bun) bun)

help: ## List the commands
	@grep -E '^[a-z0-9-]+:.*##' $(MAKEFILE_LIST) | sed -E 's/:.*## /\t/' | expand -t 20

bootstrap: ## Install the pinned tools into .cache/tools, verified by checksum
	scripts/bootstrap.sh

install: ## Install the JavaScript dependencies
	$(BUN) install --frozen-lockfile

build: install ## Build dist/local-base for this machine
	$(BUN) run build

run: install ## Run a gateway on a throwaway root in .scratch (PORT=26400, runtimes from 26410)
	mkdir -p .scratch && $(BUN) src/main.ts --root "$(CURDIR)/.scratch/root" --non-interactive serve --host 127.0.0.1 --port $(PORT) \
	  --runtime-port-base 26410

test: install ## Tests; needs no models or GPU
	$(BUN) test --only-failures

check: install ## Formatting, types, repo guards and generated files; quick, runs no tests
	$(BUN) run check
	scripts/check-repo-hygiene.sh
	scripts/tailwind.sh --check
	$(BUN) scripts/openapi-docs.ts --check && $(BUN) scripts/environment-docs.ts --check && $(BUN) scripts/catalog-feed.ts --check

format: install ## Format the TypeScript
	$(BUN) run format

css: ## Compile the web interface's CSS
	scripts/tailwind.sh

e2e: install ## The browser suite in headless Chrome, against fake backends
	test/browser/e2e.sh

rehearse: ## Rehearse a release from local artifacts; publishes nothing. Needs make bootstrap
	scripts/release/rehearse.sh

docs: ## Build the documentation site into .cache/docs-site/book. Needs make bootstrap
	scripts/docs-site.sh

hooks: ## Optional: format and repo guard checks before each commit
	git config core.hooksPath .githooks

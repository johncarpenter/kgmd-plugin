MCPB_NAME = kgmd-desktop
VERSION = $(shell node -e "console.log(require('./plugins/kgmd/server/package.json').version)")
ARCH = $(shell uname -m)
OS = $(shell uname -s | tr A-Z a-z)

.PHONY: build pack mcpb clean test

build:
	cd plugins/kgmd/server && npm run build

test:
	cd plugins/kgmd/server && npm test

# Plugin package (source only — bootstraps via start.sh)
pack: build
	@echo "Building $(MCPB_NAME)-$(VERSION).mcpb"
	@rm -f $(MCPB_NAME)-$(VERSION).mcpb
	@zip -r $(MCPB_NAME)-$(VERSION).mcpb \
		manifest.json \
		plugins/kgmd/server/src/ \
		plugins/kgmd/server/package.json \
		plugins/kgmd/server/package-lock.json \
		plugins/kgmd/server/tsconfig.json \
		plugins/kgmd/.claude-plugin/ \
		plugins/kgmd/.mcp.json \
		plugins/kgmd/scripts/ \
		plugins/kgmd/commands/ \
		plugins/kgmd/skills/
	@echo "Done: $(MCPB_NAME)-$(VERSION).mcpb"

# Desktop extension (pre-built — includes dist/ and node_modules/)
mcpb: build
	@echo "Building $(MCPB_NAME)-$(VERSION)-$(OS)-$(ARCH).mcpb"
	@rm -f $(MCPB_NAME)-$(VERSION)-$(OS)-$(ARCH).mcpb
	@rm -rf .mcpb-staging
	@mkdir -p .mcpb-staging
	@# Generate manifest with direct node command (no bash bootstrap)
	@node -e ' \
		const m = require("./manifest.json"); \
		m.server.entry_point = "plugins/kgmd/server/dist/index.js"; \
		m.server.mcp_config.command = "node"; \
		m.server.mcp_config.args = ["$${__dirname}/plugins/kgmd/server/dist/index.js"]; \
		m.compatibility.platforms = ["$(OS)"]; \
		process.stdout.write(JSON.stringify(m, null, 2) + "\n"); \
	' > .mcpb-staging/manifest.json
	@cp -r plugins .mcpb-staging/plugins
	@# Install production-only deps in staging
	@cd .mcpb-staging/plugins/kgmd/server && npm ci --omit=dev 2>&1 | tail -1
	@rm -rf .mcpb-staging/plugins/kgmd/server/src \
		.mcpb-staging/plugins/kgmd/server/tests \
		.mcpb-staging/plugins/kgmd/scripts \
		.mcpb-staging/plugins/kgmd/server/tsconfig.json \
		.mcpb-staging/plugins/kgmd/server/package-lock.json \
		.mcpb-staging/plugins/kgmd/server/.gitignore
	@cd .mcpb-staging && zip -r ../$(MCPB_NAME)-$(VERSION)-$(OS)-$(ARCH).mcpb \
		manifest.json \
		plugins/kgmd/server/dist/ \
		plugins/kgmd/server/node_modules/ \
		plugins/kgmd/server/package.json \
		plugins/kgmd/.claude-plugin/ \
		plugins/kgmd/commands/ \
		plugins/kgmd/skills/ \
		-x "*.ts" "*.map"
	@rm -rf .mcpb-staging
	@echo "Done: $(MCPB_NAME)-$(VERSION)-$(OS)-$(ARCH).mcpb"

clean:
	rm -f *.mcpb
	rm -rf plugins/kgmd/server/dist .mcpb-staging

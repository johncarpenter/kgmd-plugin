MCPB_NAME = kgmd-desktop
VERSION = $(shell node -e "console.log(require('./plugins/kgmd/server/package.json').version)")

.PHONY: build pack clean test

build:
	cd plugins/kgmd/server && npm run build

test:
	cd plugins/kgmd/server && npm test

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
		plugins/kgmd/hooks/ \
		plugins/kgmd/scripts/ \
		plugins/kgmd/commands/ \
		plugins/kgmd/skills/ \
		-x "*__pycache__*"
	@echo "Done: $(MCPB_NAME)-$(VERSION).mcpb"

clean:
	rm -f *.mcpb
	rm -rf plugins/kgmd/server/dist

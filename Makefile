MCPB_NAME = kgmd-desktop
VERSION = $(shell python3 -c "import tomllib; print(tomllib.load(open('pyproject.toml','rb'))['project']['version'])")

.PHONY: pack clean test sync

pack:
	@echo "Building $(MCPB_NAME)-$(VERSION).mcpb"
	@rm -f $(MCPB_NAME)-$(VERSION).mcpb
	@zip -r $(MCPB_NAME)-$(VERSION).mcpb \
		manifest.json \
		pyproject.toml \
		plugins/kgmd/server/ \
		-x "*.pyc" "*__pycache__*" "*.egg-info*"
	@echo "Done: $(MCPB_NAME)-$(VERSION).mcpb"

test:
	python3 -m pytest tests/ -v

clean:
	rm -f *.mcpb
	find . -type d -name __pycache__ -exec rm -rf {} + 2>/dev/null || true
	find . -type d -name "*.egg-info" -exec rm -rf {} + 2>/dev/null || true

sync:
	@echo "Syncing vendored modules from kgmd..."
	cp ../kgmd/kgmd/schema.py plugins/kgmd/server/schema.py
	cp ../kgmd/kgmd/config.py plugins/kgmd/server/config.py
	cp ../kgmd/kgmd/db.py plugins/kgmd/server/db.py
	cp ../kgmd/kgmd/query.py plugins/kgmd/server/query.py
	cp ../kgmd/kgmd/embed.py plugins/kgmd/server/embed.py
	cp ../kgmd/kgmd/ingest.py plugins/kgmd/server/ingest.py
	@echo "Done. Remember to update imports from 'kgmd.X' to relative '.X'"

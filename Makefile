# NAME has to match src/constants.js, metadata.json and the schema.
NAME := swell
UUID := $(NAME)@kendell.dev
STAGE := build/stage
ZIP := build/$(UUID).shell-extension.zip
# prep_test.py needs numpy, and fails without it: make test PREP_PYTHON=/path/to/python
PREP_PYTHON ?= python3

.PHONY: all stage wheel zip install uninstall test pot clean

all: zip

stage:
	rm -rf $(STAGE)
	mkdir -p $(STAGE)
	cp -r src/. $(STAGE)/
	cp LICENSE $(STAGE)/
	glib-compile-schemas --strict $(STAGE)/schemas
	@if command -v msgfmt >/dev/null; then \
		for po in po/*.po; do [ -e "$$po" ] || continue; l=$$(basename "$$po" .po); \
			mkdir -p $(STAGE)/locale/$$l/LC_MESSAGES; msgfmt -o $(STAGE)/locale/$$l/LC_MESSAGES/$(NAME).mo "$$po"; done; fi

# The prep package as one small wheel: setup in Settings installs from it. Dependencies are downloaded then, never bundled.
# uv writes a .gitignore next to the wheel, and setuptools writes build/ and egg-info into prep/: none of that ships or stays.
wheel: stage
	@command -v uv >/dev/null || { echo "make zip needs uv to build the prep wheel: https://docs.astral.sh/uv/getting-started/installation/" >&2; exit 1; }
	rm -rf build/wheel prep/build prep/*.egg-info
	(cd prep && uv build --wheel --out-dir ../build/wheel); rc=$$?; rm -rf prep/build prep/*.egg-info; exit $$rc
	mkdir -p $(STAGE)/prep
	cp build/wheel/*.whl $(STAGE)/prep/
	python3 tools/wheel-info.py $(STAGE)/prep > $(STAGE)/prep/wheel.json

zip: wheel
	cd $(STAGE) && rm -f ../$(UUID).shell-extension.zip && python3 -c "import shutil; shutil.make_archive('../$(UUID).shell-extension', 'zip', '.')"
	@echo "built $(ZIP)"

install: zip
	gnome-extensions install --force $(ZIP)
	@echo "Now log out and back in (Wayland can't restart the shell), then: gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)

test:
	gjs -m tests/position-clock.test.js
	gjs -m tests/lyrics.test.js
	gjs -m tests/song-aliases.test.js
	gjs -m tests/lyrics-service.test.js
	gjs -m tests/palette.test.js
	gjs -m tests/wrap.test.js
	gjs -m tests/tracks.test.js
	gjs -m tests/live.test.js
	gjs -m tests/cells.test.js
	gjs -m tests/prep-setup.test.js
	gjs -m tests/lyrics-store.test.js
	gjs -m tests/answers.test.js
	gjs -m tests/song-index.test.js
	python3 tests/prep_state_test.py
	gjs -m tests/power.test.js
	$(PREP_PYTHON) tests/prep_test.py

pot:
	python3 tools/make-pot.py > po/$(NAME).pot

clean:
	rm -rf build

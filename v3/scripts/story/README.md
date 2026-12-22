# From engineering teams to software factories

A standalone presentation about Mainworks. The four stages follow one invoice download from manual work to pairing, engineer-started loops and a software factory. Slides 4 and 5 show the same three results before and after the Coordinator takes over. Each result triggers work according to the team’s rules. The monthly merge figures are illustrative. The enterprise rollout slides cover access, required evidence and a small pilot. The film remains an optional final slide. The film illustrates a project with AI visual QA, evidence capture and release checks configured. The film uses the Kokoro af_heart synthetic English voice and an original synthesized score. Claude Code created the original deck and animation. Codex revised the narrative, visuals and narration.

The trigger-and-loop framing draws on [Lauren Tan’s conversation with Matt Palmer](https://www.youtube.com/watch?v=7_kbBlaCQ9k). The Coordinator and invoice examples illustrate how Mainworks applies that idea.

## Edit the film

The film opens with one engineer directing many changes. It traces four stages of engineering by showing who starts the next step, from a person to the Coordinator. Each paragraph in `story.txt` corresponds to one scene in `movie.html`. Each line gets its own spoken take and caption. Short pauses separate lines, and the renderer blends the scenes during the longer breaks. After timing changes, check the duration in `index.html` and `slides.cjs` and the playback checks in `check.cjs`.

## Build

From a private output folder with kokoro-v1.0.onnx and voices-v1.0.bin from [Kokoro ONNX](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0) and the deck’s original manual.jpg, point STORY to this source directory. Install kokoro-onnx==0.6.1, soundfile and python-pptx in a Python environment. Node must resolve Playwright and /usr/bin/chromium must be installed. The encoder uses FFmpeg with libx264.

```sh
python "$STORY/narrate.py"
node "$STORY/render.cjs" --preview
cp scene-00.jpg poster.jpg
node "$STORY/render.cjs"
mkdir -p web
cp "$STORY/index.html" "$STORY/story.txt" manual.jpg poster.jpg story.mp4 story.vtt web/
# Serve web at http://127.0.0.1:19748/ with byte range support
```

With the server running, in a second terminal in the same output folder, run the browser checks and export the presentation.

```sh
node "$STORY/check.cjs" http://127.0.0.1:19748/
node "$STORY/slides.cjs" http://127.0.0.1:19748/
python "$STORY/package.py"
cp Mainworks.pptx web/
```

Publish only the web directory using a server that supports byte ranges. The PowerPoint keeps slide layouts as images with the film embedded as a video object. To change slide content, edit index.html and export again.

## Open from Help

The Mainworks dashboard can serve the built deck itself. Keep the web directory outside the repository, because generated media must not be committed. Set `MW_HELP_DECK` to its absolute path before starting the dashboard:

```sh
MW_HELP_DECK="$PWD/web" mw serve
```

The Help, Design decisions and Architecture pages then show a Slide deck link beside Overview. It opens `/help/deck/` in a new tab on the same port. The dashboard serves only index.html, manual.jpg, poster.jpg, story.mp4, story.vtt, story.txt and Mainworks.pptx from that directory, plus the optional architecture film files below, with byte ranges for video seeking. It never lists the directory and refuses symlinks and any other file name.

If `MW_HELP_DECK` is unset, relative, a symlink, or missing any of the seven files as regular files, the link is hidden and `/help/deck/` returns 404.

## Optional architecture film

A complete deck can also hold architecture.mp4, architecture.vtt and architecture.txt. The HTML player and these media files are managed separately outside Git, and older decks without them keep working. The dashboard serves each film file that exists as a regular file, with the same symlink refusal, content types and byte ranges as the story film. Film files never make an incomplete deck available.

When all three exist as regular files, the Mainworks architecture page shows one link to `/help/deck/#architecture-film` in a new tab, so index.html must provide that anchor. Help and Design decisions do not show it. A missing, symlinked or non-regular film file hides the link and that file returns 404.

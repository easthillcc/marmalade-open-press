# Docker

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

The same kitchen, in a box. The output depends on the machine: the build of Chromium, the fonts that are installed, and, when you ask for that engine, the version of Ghostscript. In a container they are the same every time, and a page you do not trust has a closed room to be opened in.

The image is built by you, from the `Dockerfile` at the root of the repository. It is not published to a registry yet.

## Build

From a clone, with Docker running:

```sh
docker build -t open-press .
```

The first build compiles Ghostscript and takes several minutes. Later builds reuse what did not change. The image is about 2.7 GB, most of it the browsers in the base image.

## Run the command line

Mount the folder that holds your page and your profile as `/work`, then give the file names as you would to `open-press` itself:

```sh
docker run --rm -v "$PWD:/work" open-press flyer.html flyer.pdf --check
```

The PDF is written next to the page, in the folder you mounted. Every option of the [command line](../README.md#command-line) works the same way.

To use your printer's profile, put it in the same folder and name it relative to `/work`:

```sh
docker run --rm -v "$PWD:/work" open-press flyer.html flyer.pdf --profile printer.icc --bleed 3 --check
```

The other formats work too. The native engine makes them, as it does outside a container:

```sh
docker run --rm -v "$PWD:/work" open-press flyer.html flyer.pdf --profile printer.icc --format x1a --check
```

Ghostscript is no longer needed for them. It stays in the image all the same: the image promises the same output every time for both engines, and `--engine ghostscript` is only the same every time when the Ghostscript is.

```sh
docker run --rm -v "$PWD:/work" open-press flyer.html flyer.pdf --profile printer.icc --format x1a --engine ghostscript --check
```

The tool runs as a user without special rights. If the output file cannot be written, the folder you mounted is not writable by it: make the folder writable, or add `--user "$(id -u):$(id -g)"` to the `docker run`.

A page that needs files from its own folder (pictures, a style sheet) finds them, because the whole folder is mounted. A page that is a web address is fetched from inside the container, with the container's network.

## Run the MCP server

The server talks on standard input and output, so the container needs `-i` and no terminal. In a client that reads an `mcpServers` block:

```json
{
  "mcpServers": {
    "open-press": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "-v", "/path/to/your/work:/work", "open-press", "mcp"]
    }
  }
}
```

Replace `/path/to/your/work` with the folder the assistant may read and write. It sees that folder as `/work`, and nothing else on your machine, which is the point: the [server's note in SECURITY.md](../SECURITY.md#the-mcp-server) says it is confined to a folder only when you set `OPEN_PRESS_ROOT`, and in a container the mounted folder is the boundary. To have the server refuse paths outside `/work` as well, add `"-e", "OPEN_PRESS_ROOT=/work"` before the image name. Tell the assistant to use paths under `/work`. The paths in the report are paths inside the container, such as `/work/flyer.pdf`.

## The sandbox

Playwright starts Chromium with Chromium's own sandbox switched off, and the tool does not change that. Inside a container that is the usual setting: the sandbox needs rights that a container does not give by default, and the container is the boundary instead. The image runs as the unprivileged `pwuser`. No flag beyond the mount is needed for any of the commands above.

Chromium's own sandbox does start in the image if it is asked for and the container is given `--cap-add=SYS_ADMIN`; the tool does not ask for it, so there is no reason to add that capability, which widens what the container can do.

A page's scripts still run, and the container still has a network. For a page you do not trust, add `--network none` to the `docker run`: the page can then load nothing from outside, only what is in the mounted folder.

## What is pinned

- **Chromium** comes from the base image, `mcr.microsoft.com/playwright:v1.65.0-noble`. Its tag is the Playwright version in `package.json`, so the Chromium build is the one that version was tested with.
- **Ghostscript** is 10.06.0, built from the source release in the `Dockerfile` and checked against its SHA-256. It is used only with `--engine ghostscript`. The tests were written with this version. The Ghostscript that Ubuntu 24.04 ships (10.02.1) stops on the profile options of the `x1a`, `x3` and `tiff` steps, which is why the image does not use it.
- **The packages of the tool** come from `package-lock.json`, with `npm ci --omit=dev`.
- **Node** is whatever the base image carries: 26.13.1 in the image checked below. The tool needs Node 22 or later.

The base tag is a version, not a digest, so a rebuild months later can pick up a rebuilt base image. To pin it exactly, replace the tag with the digest of `docker buildx imagetools inspect mcr.microsoft.com/playwright:v1.65.0-noble`.

## Fonts

Chromium draws the text of the page with the fonts it finds. The image has the fonts of the Playwright base image, plus Liberation (which stands in for Arial, Times New Roman and Courier New) and DejaVu. A page that names any other font on the machine you wrote it on will get a different one here.

Bring the fonts with the page: web fonts in the CSS (`@font-face`, with the font file in the mounted folder) are the way. Or add fonts to the image with a line in a `Dockerfile` of your own, built on this one:

```dockerfile
FROM open-press
USER root
COPY fonts/ /usr/local/share/fonts/
RUN fc-cache -f
USER pwuser
```

## What was checked

On an arm64 machine (Apple silicon, through Docker on OrbStack), with the image built as above:

- `poster.html` from `examples/` with `--bleed 3 --check`, and again with `--format x1a`, wrote their PDFs and printed the usual report. The x1a run said `Format: PDF/X-1a:2001, written by Ghostscript 10.06.0`. `--format tiff` wrote a TIFF.
- `gs --version` in the image says 10.06.0.
- The project's tests, run in the container on a copy of the repository (`npm ci`, `npm test`): all passed, none skipped.
- `open-press mcp` over `docker run -i` answered an `initialize` request.
- Chromium started with its sandbox off as `pwuser` with no extra flags, and with its sandbox on only with `--cap-add=SYS_ADMIN`.

These checks were made with version 1.2.0, when Ghostscript was the only engine for `x1a` and `tiff`. They have not been made again since the native engine became the default. With it, the same x1a run says `written by Marmalade Open Press`, and `--engine ghostscript` gives the line above.

Not checked: the image with the native engine as the default, an amd64 machine, another Docker than OrbStack, Windows, and a client that starts the MCP server from its `mcpServers` block.

## What it does not do

The image does not make the output certified, and it does not replace the printer's preflight. It only makes the same input give the same file, wherever it is built.

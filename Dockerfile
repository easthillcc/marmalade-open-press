# Marmalade Open Press, made by Marmalade (https://marmalade.family). Copyright (c) 2026 East Hill. MIT licence.
#
# Runs open-press in a container, so that the output does not depend on the machine it was built on.
# The base image is Playwright's own, at the same version as package.json pins (1.66.1): it brings
# Chromium at the build that Playwright version was tested with.

# Ghostscript is optional now: the native engine makes every format without it. It stays in the image,
# because the image promises the same output every time for both engines, and --engine ghostscript is
# only the same every time when the Ghostscript is.
# It is built from the source release 10.08.1, a security release. The tests pass with it.
# Ubuntu 24.04 ships 10.02.1, which stops on the profile options of the x1a, x3 and tiff steps
# ("rangecheck in .putdeviceprops"). The checksum is the one GitHub lists for the release file.
FROM mcr.microsoft.com/playwright:v1.66.1-noble AS ghostscript
ARG GS_VERSION=10.08.1
ARG GS_TAG=gs10081
ARG GS_SHA256=a5e504299d3a605b86d7306d73f8be37a4531a492de2bccc22f4c3ff3b1c6594
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config curl ca-certificates libfontconfig1-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL -o gs.tar.gz "https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/${GS_TAG}/ghostscript-${GS_VERSION}.tar.gz" \
 && echo "${GS_SHA256}  gs.tar.gz" | sha256sum -c - \
 && tar xzf gs.tar.gz --strip-components=1 \
 && ./configure --prefix=/opt/ghostscript --without-x --disable-cups --disable-gtk --without-tesseract --without-libpaper \
 && make -j"$(nproc)" \
 && make install \
 && rm -rf /opt/ghostscript/share/doc /opt/ghostscript/share/man

FROM mcr.microsoft.com/playwright:v1.66.1-noble

LABEL org.opencontainers.image.title="Marmalade Open Press" \
      org.opencontainers.image.description="HTML to print-ready CMYK PDF/X, with Chromium inside, and Ghostscript for --engine ghostscript." \
      org.opencontainers.image.source="https://github.com/easthillcc/marmalade-open-press" \
      org.opencontainers.image.url="https://marmalade.family" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="East Hill"

# Ghostscript is used only with --engine ghostscript, for the formats x1a, x3 and tiff.
COPY --from=ghostscript /opt/ghostscript /opt/ghostscript
ENV PATH="/opt/ghostscript/bin:${PATH}"

# Fonts: the base image has many already, but not the common Arial, Times and Courier look-alikes.
# Liberation (metric-compatible with those three) and DejaVu are small and open.
# Pages should still bring their own web fonts.
# libfontconfig1 is the one library Ghostscript needs that the base image may not carry.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-liberation fonts-dejavu-core libfontconfig1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/open-press
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY src ./src
COPY presets ./presets
COPY skills ./skills
COPY NOTICE LICENSE ./
RUN ln -s /opt/open-press/bin/open-press.js /usr/local/bin/open-press

USER pwuser
WORKDIR /work
ENTRYPOINT ["open-press"]

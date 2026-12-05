# Headless container image for CI and VM use.
#
# Build (from the repo root, after `npm run build:dist`):
#   docker build -f docker/Dockerfile \
#     --build-arg TARGET=amd64 \
#     --build-arg DEB=dist/lc_1.3.0_amd64.deb \
#     -t local-chromium .
#
# Run a smoke test (browser is downloaded into the image at build time):
#   docker run --rm local-chromium doctor
#   docker run --rm local-chromium launch about:blank --headless
#
# For a persistent browser cache, mount /ms-playwright instead of baking it in:
#   docker run --rm -v "$PWD/ms-playwright:/ms-playwright" local-chromium doctor

FROM debian:bookworm-slim

ARG TARGET=amd64
ARG DEB=dist/lc_1.3.0_amd64.deb

ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Chromium's shared library set. Keep this in sync with `npx playwright install-deps chromium`.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libatspi2.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    xdg-utils \
    && rm -rf /var/lib/apt/lists/*

COPY ${DEB} /tmp/lc.deb
RUN dpkg -i /tmp/lc.deb && rm /tmp/lc.deb

# Fail the image build if the browser cannot be provisioned; this is the VM/CI story.
RUN lc install-browser

# Headless by default here: a container has no display.
ENV LC_HEADLESS=1

ENTRYPOINT ["lc"]
CMD ["doctor"]

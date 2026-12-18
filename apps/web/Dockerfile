# Build context is the REPO ROOT, not apps/web — the lockfile and workspace
# manifest live there:
#
#   docker build -f apps/web/Dockerfile -t claude-whatsapp-mcp-web .
#
# On Railway, set this service's root directory to the repo root and its
# Dockerfile path to apps/web/Dockerfile.

FROM node:22.23.2-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# Pinned local speech recognition. Audio never leaves this private service.
FROM node:22.23.2-alpine AS speech
RUN apk add --no-cache cmake g++ make git curl
RUN for attempt in 1 2 3; do git clone --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp /whisper && break; rm -rf /whisper; sleep 2; done \
    && test "$(git -C /whisper rev-parse HEAD)" = "96ec4d9823e9d0211944172da35f9f29134af990" \
    && cmake -S /whisper -B /whisper/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_BACKEND_DL=OFF -DWHISPER_BUILD_TESTS=OFF \
    && cmake --build /whisper/build --target whisper-cli --parallel 2
RUN curl --fail --location --retry 3 https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin -o /whisper/ggml-tiny.bin \
    && echo "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21  /whisper/ggml-tiny.bin" | sha256sum -c - \
    && /whisper/build/bin/whisper-cli -m /whisper/ggml-tiny.bin -f /whisper/samples/jfk.wav -otxt -of /whisper/smoke -l en -t 2 \
    && grep -qi country /whisper/smoke.txt


# ── deps ─────────────────────────────────────────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
# No BuildKit cache mount here on purpose. Railway rejects one unless its id is
# prefixed with that service's own id (`id=s/<service-id>-<target>`), which would
# hardcode a single Railway service into this Dockerfile and break every other
# build context.
#
# Little is lost: the layer above is keyed on the lockfile, so an unchanged
# lockfile skips this step entirely, and Railway's builders are ephemeral so a
# store cache would rarely survive between builds anyway.
RUN pnpm install --frozen-lockfile --filter web...


# ── build ────────────────────────────────────────────────────────────────────
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web ./apps/web
# `nuxt build` here, not `pnpm build` — the package script passes
# `--dotenv ../../.env`, which does not exist in the image. Runtime config comes
# from NUXT_* environment variables instead.
RUN cd apps/web && pnpm exec nuxt build


# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:22.23.2-alpine AS runtime
RUN apk add --no-cache ffmpeg poppler-utils fontconfig font-dejavu
WORKDIR /app
ENV NODE_ENV=production
# NITRO_PORT is deliberately NOT set. Nitro resolves `NITRO_PORT || PORT`, so
# pinning it here would make the server ignore the port Railway assigns. Unset,
# it falls back to 3000 for local runs.
#
# Binding :: accepts both IPv6 and IPv4. Legacy Railway environments route the
# private network over IPv6 only, where 0.0.0.0 is unreachable.
ENV NITRO_HOST=::

# The Nitro output is self-contained; no node_modules needed.
COPY --from=build /app/apps/web/.output ./.output
COPY --from=speech /whisper/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=speech /whisper/ggml-tiny.bin /opt/whisper/ggml-tiny.bin
COPY --from=speech /whisper/LICENSE /opt/whisper/LICENSE
RUN whisper-cli --help >/dev/null 2>&1

USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]

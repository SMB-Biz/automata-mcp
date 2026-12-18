# Preserve the exact engine, dependencies, migrations and runtime already deployed.
FROM ghcr.io/operational-intelligence-inc/evolution-api-reforged:3.6.3@sha256:21ff286a69e2445718d1d7b4111e5c1e889644d5efd8299422a1489d71f3b79a AS build
USER root
RUN apk add --no-cache git
WORKDIR /upstream
RUN git init && git remote add origin https://github.com/Operational-Intelligence-Inc/evolution-api-reforged.git \
 && git fetch --depth 1 origin c7e5638043c40b37feda2b6dd13f15546ea6f058 \
 && git checkout --detach FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = c7e5638043c40b37feda2b6dd13f15546ea6f058
WORKDIR /evolution
COPY apps/whatsapp-engine /helpful
RUN cp -R /upstream/src ./src && cp /upstream/tsconfig.json ./tsconfig.json \
 && node /helpful/apply-patch.mjs && node /helpful/patch-baileys.mjs && npm run build
FROM ghcr.io/operational-intelligence-inc/evolution-api-reforged:3.6.3@sha256:21ff286a69e2445718d1d7b4111e5c1e889644d5efd8299422a1489d71f3b79a
COPY --from=build /evolution/dist /evolution/dist

COPY --from=build /evolution/node_modules/baileys/lib/Socket/chats.js /evolution/node_modules/baileys/lib/Socket/chats.js
COPY --from=build /evolution/node_modules/baileys/lib/Utils/process-message.js /evolution/node_modules/baileys/lib/Utils/process-message.js
COPY --from=build /evolution/node_modules/baileys/lib/Utils/helpful-read-state-recovery.mjs /evolution/node_modules/baileys/lib/Utils/helpful-read-state-recovery.mjs

COPY --from=build /evolution/node_modules/baileys/lib/Socket/messages-send.js /evolution/node_modules/baileys/lib/Socket/messages-send.js

COPY --from=build /evolution/node_modules/baileys/lib/Utils/app-state.js /evolution/node_modules/baileys/lib/Utils/app-state.js
COPY --from=build /evolution/node_modules/baileys/lib/Utils/helpful-snapshot-audit.mjs /evolution/node_modules/baileys/lib/Utils/helpful-snapshot-audit.mjs
RUN cd /evolution && node --input-type=module -e "await import('baileys')"
# Exercise the actual pinned protobuf implementation, not a mock of its API.
RUN cd /evolution && node --input-type=module -e "import assert from 'node:assert/strict'; const {WAProto:proto}=await import('baileys'); const key=Buffer.alloc(32,7); const persisted=JSON.parse(JSON.stringify(proto.Message.AppStateSyncKeyData.create({keyData:key}))); assert.equal(typeof persisted.keyData,'string'); const decoded=proto.Message.AppStateSyncKeyData.fromObject(persisted); assert.deepEqual(Buffer.from(decoded.keyData),key); assert.equal(decoded.keyData.length,32);"

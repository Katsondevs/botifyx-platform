# the clean system each user's terminal starts from: no node, git or other tools
FROM debian:bookworm-slim AS guest
RUN echo 'APT::Sandbox::User "root";' > /etc/apt/apt.conf.d/99botifyx

FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DATA_DIR=/data

RUN apt-get update && apt-get install -y --no-install-recommends proot ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data

COPY --from=guest / /opt/rootfs

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY . .
RUN chmod +x start.sh

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["./start.sh"]

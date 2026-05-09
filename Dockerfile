FROM node:20-slim AS base

WORKDIR /app
ENV NODE_ENV=production

# Build args:
#   TLS_IMPERSONATE  unset/0 - default, optional dependency is skipped
#                    1       - install node-tls-client (pulls native .so)
ARG TLS_IMPERSONATE=0

COPY package.json ./

# When TLS impersonation is requested at build time we install everything
# including the optional dep. Otherwise we explicitly skip it: the package
# pulls a ~100MB platform-specific shared object via koffi which most users
# do not need.
RUN if [ "$TLS_IMPERSONATE" = "1" ]; then \
        npm install --omit=dev; \
    else \
        npm install --omit=dev --omit=optional; \
    fi

COPY src ./src

EXPOSE 8080
CMD ["node", "src/index.js"]

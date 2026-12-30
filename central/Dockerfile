# ---- build
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && rm -f dist/config.json dist/config.example.json

# ---- serve (HTTPS is required for the microphone)
FROM nginx:1.27-alpine
RUN apk add --no-cache openssl
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/10-certificate.sh /docker-entrypoint.d/10-certificate.sh
COPY deploy/20-media-proxy.sh /docker-entrypoint.d/20-media-proxy.sh
RUN chmod +x /docker-entrypoint.d/10-certificate.sh /docker-entrypoint.d/20-media-proxy.sh
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 443

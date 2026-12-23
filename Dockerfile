FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV PORT=8787
ENV DATABASE_PATH=/data/yugen-community.db
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "src/index.js"]

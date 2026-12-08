FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
USER root
ENV NODE_ENV=production
EXPOSE 9417
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]

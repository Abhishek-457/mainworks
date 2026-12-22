FROM node:26-alpine
WORKDIR /work
COPY src src
COPY input input
USER node
CMD ["sh","-c","node src/cli.mjs < input"]

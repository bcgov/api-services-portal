#FROM node:lts-alpine3.17
FROM node:22.23.4-alpine3.23

ARG APP_VERSION
ENV NEXT_PUBLIC_APP_VERSION=${APP_VERSION}

ARG APP_REVISION
ENV NEXT_PUBLIC_APP_REVISION=${APP_REVISION}

RUN apk add curl jq

WORKDIR /app

COPY src/*.json ./
RUN npm install --legacy-peer-deps

COPY src ./

RUN COOKIE_SECRET=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))') npm run build

# Create the /.npm directory and grant access to group 0 to allow npm v9 to work
# See: https://docs.openshift.com/container-platform/4.11/openshift_images/create-images.html#use-uid_create-images
RUN mkdir /.npm
RUN chgrp -R 0 /.npm && \
    chmod -R g=u /.npm

ENTRYPOINT [ "npm", "run" ]
CMD [ "start"]

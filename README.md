# roborally

Browser-based [RoboRally](https://en.wikipedia.org/wiki/RoboRally) board game implementation built with [Meteor 3](https://www.meteor.com).
The UI is React with Tailwind CSS, and the components, game models, game logic and server methods are
TypeScript. The app is written as ES modules throughout and compiled with Meteor's modern build stack — Rspack for bundling, SWC for transpilation and minification, PostCSS for Tailwind.

## port

This project is a Meteor 3 port of the [blinkingnoise/roborally](https://github.com/blinkingnoise/roborally) Meteor 2 fork of the original
[marcelpanse/roborally](https://github.com/marcelpanse/roborally) Meteor-based project. The Meteor 3 version has some significant refactoring,
but the core game logic and models remain mostly unchanged. The main focus of this port is to update the codebase
to be compatible with Meteor 3 and modern dependencies. A new repository was created for this port to avoid
confusion with the original Meteor 1 and 2 versions.

Goals of this project:

- use the latest Meteor release (3.6 as of November 2026)
- modernize the codebase and update dependencies
- replace the Blaze/Bootstrap UI with React/Tailwind
- stabilize gameplay
- run in docker

## running

With `docker compose`

```
services:
  mongo:
    restart: unless-stopped
    image: mongo:7.0
    container_name: mongo
    volumes:
      - mongo-data:/data/db
      - mongo-configdb:/data/configdb
    networks:
      - rrnet

  roborally:
    restart: unless-stopped
    image: yieldtoben/roborally:latest
    container_name: roborally
    ports:
      - "3000:3000"
    depends_on:
      - mongo
    environment:
      - MONGO_URL=mongodb://mongo:27017/roborally
      - ROOT_URL=http://localhost:3000
#      - MAIL_URL=smtp://user:password@mailhost:port
#      - DEBUG_LOG=true
#      - HTTP_FORWARDED_COUNT=1  # the number of reverse proxies in front of the app
      - >
        METEOR_SETTINGS={
          "ADMIN_EMAILS": [],
          "ALLOWED_EMAILS": [],
          "ALLOWED_DOMAINS": [],
          "VERIFY_EMAILS": false,
          "MAIL_FROM": ""
        }
    networks:
      - rrnet

volumes:
  mongo-data:
  mongo-configdb:

networks:
  rrnet:
    driver: bridge
```

The image is a production Meteor bundle, so it reads its settings from `METEOR_SETTINGS` as above.
`docker-compose.yml` in the repo is the same file.

`ADMIN_EMAILS` lists the addresses that get the admin screens. Sign up with your address, then add it and
restart. With `VERIFY_EMAILS` off, nobody can sign up with a listed address, and the rights go only to
accounts that held a listed address when the server started, so an account an admin adds with one gets
them at the next restart; with it on, a listed address gets them once it is verified. Players cannot change
their own email to a listed address, and the server logs a warning at startup for each listed address that
has no account yet.

## development

Setup, the dev Docker image, tests and lint/format are in
[CONTRIBUTING.md](https://github.com/ben-morin/roborally/blob/main/CONTRIBUTING.md).

## links

[![GitHub repo](https://img.shields.io/badge/github-repo-blue?logo=github)](https://github.com/ben-morin/roborally)
[![GitHub Release](https://img.shields.io/github/v/release/ben-morin/roborally)](https://github.com/ben-morin/roborally/releases/latest)
[![GitHub last commit (branch)](https://img.shields.io/github/last-commit/ben-morin/roborally/main)](https://github.com/ben-morin/roborally)
[![GitHub branch check suites](https://img.shields.io/github/check-suites/ben-morin/roborally/main)](https://github.com/ben-morin/roborally)
[![Docker repo](https://img.shields.io/badge/dockerhub-repo-6172FF?logo=docker&logoColor=white)](https://hub.docker.com/r/yieldtoben/roborally)
[![Docker pulls](https://img.shields.io/docker/pulls/yieldtoben/roborally?color=6172FF)](https://hub.docker.com/r/yieldtoben/roborally)

## license

GNU General Public License (GPL) 2.0

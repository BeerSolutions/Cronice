# Cronice

A distributed task scheduler and job runner with a web UI, built on Node.js.

Cronice is a fork of [Cronicle](https://github.com/jhuckaby/Cronicle) by Joseph Huckaby, maintained to continue development after the end of life of Cronicle v1 (31 December 2026). The upstream project points users to its successor, xyOps; Cronice stays on the Cronicle v1 codebase.

[![CI](https://github.com/BeerSolutions/Cronice/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/BeerSolutions/Cronice/actions/workflows/ci.yml)

![Job details screenshot](https://pixlcore.com/software/cronicle/screenshots-new/job-details-complete.png)

*Screenshot from the upstream Cronicle project.*

## What's different from Cronicle v1

Everything in Cronicle v1 works as before. On top of it, this fork adds:

- **Dark mode.** A sun/moon toggle in the header, with an automatic mode that follows the system theme. Charts, job logs and tables are themed as well ([#1](https://github.com/BeerSolutions/Cronice/pull/1), [#3](https://github.com/BeerSolutions/Cronice/pull/3)).
- **Single sign-on.** Sign in to the web UI with any OpenID Connect provider (Google Workspace, Microsoft Entra ID, Okta, Keycloak, Authentik and others). See [Single Sign-On (OIDC)](docs/Configuration.md#single-sign-on-oidc) ([#10](https://github.com/BeerSolutions/Cronice/pull/10), [#13](https://github.com/BeerSolutions/Cronice/pull/13)).
- **Maximum jobs per server group.** A server group can limit how many jobs each of its servers runs at once ([#6](https://github.com/BeerSolutions/Cronice/pull/6)).
- **Aborting a Shell Script job stops everything it started.** Background processes launched by the script are no longer left running ([#5](https://github.com/BeerSolutions/Cronice/pull/5)).
- **`control.sh` works through symlinks**, for example when linked into `/usr/local/bin` ([#4](https://github.com/BeerSolutions/Cronice/pull/4)).
- **Correct schedules in more time zones.** The bundled time zone data is current again; events in some zones used to run an hour off ([#7](https://github.com/BeerSolutions/Cronice/pull/7)).
- **Security fixes and updated dependencies.** The `ws` denial-of-service advisory is fixed, and the web UI libraries (jQuery, Chart.js, Font Awesome) and the `async` library are up to date ([#7](https://github.com/BeerSolutions/Cronice/pull/7), [#9](https://github.com/BeerSolutions/Cronice/pull/9)).
- **Sturdier password forms.** A maintained password strength estimator (zxcvbn-ts), and the forms no longer break when it fails to load or when submitted twice ([#9](https://github.com/BeerSolutions/Cronice/pull/9), [#11](https://github.com/BeerSolutions/Cronice/pull/11)).
- **Continuous integration** on Node.js 22, 24 and 26 ([#2](https://github.com/BeerSolutions/Cronice/pull/2)).

## Getting started

Requirements: Linux or macOS, [Node.js](https://nodejs.org/en/download/) 22.12.0 or later, npm and git.

Install from source, as root or as a user that can write to the target directory:

```sh
git clone https://github.com/BeerSolutions/Cronice.git /opt/cronicle
cd /opt/cronicle
npm install
node bin/build.js dist
```

Edit `conf/config.json` (at least `base_app_url`, `email_from`, `smtp_hostname` and `secret_key`; see [Setup](docs/Setup.md) and [Configuration](docs/Configuration.md)). Then initialise the storage on the primary server and start the service:

```sh
bin/control.sh setup
bin/control.sh start
```

Open `http://YOUR_SERVER_HOSTNAME:3012/` and sign in with the user `admin` and password `admin`. Change the password right away.

Do not use the installer script or `control.sh upgrade` from the Cronicle documentation: both download upstream Cronicle, not this fork. To update a Cronice install, stop the service, run `git pull`, `npm install` and `node bin/build.js dist`, then start it again.

Cronice has no tagged releases of its own yet; the `v0.9.x` tags in the repository come from upstream.

## Documentation

The Cronicle v1 documentation applies to Cronice and lives in [`docs/`](docs/):

- [Setup](docs/Setup.md), including multi-server clusters
- [Configuration](docs/Configuration.md), including single sign-on
- [Web UI](docs/WebUI.md)
- [Plugins](docs/Plugins.md)
- [Command Line](docs/CommandLine.md)
- [Inner Workings](docs/InnerWorkings.md)
- [API Reference](docs/APIReference.md)
- [Security](docs/Security.md)
- [Development](docs/Development.md)

The original Cronicle v1 readme is kept as [`README-v1.md`](README-v1.md). Where the documentation mentions the install script, `control.sh upgrade` or the upstream repository, see the note above.

## Migrating from Cronicle v1

Cronice uses the same configuration format, storage layout and plugin interface as Cronicle v1, and nothing was removed from them. Point it at your existing `conf/` and data directories, or copy them over, build it (`node bin/build.js dist`) and start it. The new features are optional: single sign-on is off until `oidc` is configured, and a server group has no job limit until you set one.

Back up your data first, and stop Cronicle before starting Cronice on the same storage. Going back to Cronicle afterwards is not tested.

## License

[MIT](LICENSE.md). Copyright (c) Joseph Huckaby, the author of Cronicle, on which Cronice is based.

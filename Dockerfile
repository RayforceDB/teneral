# The same Bun the project is developed with.
FROM oven/bun:1.4.4
# The repo is mounted here at run time; the image holds no project files.
WORKDIR /teneral
# git for the worktrees; procps because the body's tests look for processes with pgrep and pkill.
# For organs (immune/organs.ts), the release archives of native dependencies the agent adopts: curl,
# tar and gzip to fetch one and look into it, and a C toolchain to build such a dependency from its
# source when the agent works on a patch for it: clang with its sanitizer runtimes, and make.
# openssh-client for ssh-keygen alone: the individual's signing key and its signatures (species/offerkey.ts).
# gh for work on GitHub: pull requests, issues, reviews. Whose account it acts as is the `github` kit's to say, not this image's.
# jq, because its releases are bare programs, which the agent can take neither as a package nor as an organ.
# There is no browser here: an agent that needs one takes the `browser` kit (body/kits.ts), which brings
# Chromium with the libraries and fonts it needs beside it. It was 600 MB of every agent's image.
# Everything else the agent reads a codebase with is not here either: ast-grep, ripgrep, fd, clangd and the
# Rayfall grammar are kits too. The C compiler above also builds that grammar, once, where the body keeps it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps \
    curl tar gzip clang libclang-rt-dev libc6-dev make openssh-client gh \
    jq \
 && rm -rf /var/lib/apt/lists/*

# Run as the owner's uid, so files written to the mounted repo stay theirs.
ARG UID=1000
ARG GID=1000
# The base image's own user would otherwise share that uid and give it its name. Its home goes too.
RUN userdel bun && rm -rf /home/bun \
 && groupadd --non-unique --gid "$GID" teneral \
 && useradd --non-unique --uid "$UID" --gid "$GID" --create-home --home-dir /home/teneral teneral
USER teneral
ENV HOME=/home/teneral
RUN git config --global --add safe.directory '*' \
 && git config --global user.name teneral \
 && git config --global user.email teneral@localhost

# The launcher, from the owner's checkout. It starts the stem of whichever generation is current.
CMD ["bun", "stem/launcher.ts"]

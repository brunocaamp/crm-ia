FROM postgres:16

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates gnupg lsb-release \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && sh -c "echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main' > /etc/apt/sources.list.d/pgdg.list" \
    && curl -fsSL https://packagecloud.io/timescale/timescaledb/gpgkey \
        -o /usr/share/keyrings/timescaledb.asc \
    && sh -c "echo 'deb [signed-by=/usr/share/keyrings/timescaledb.asc] https://packagecloud.io/timescale/timescaledb/debian/ $(lsb_release -cs) main' > /etc/apt/sources.list.d/timescaledb.list" \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        postgresql-16-pgvector \
        timescaledb-2-postgresql-16 \
    && apt-get purge -y --auto-remove curl gnupg lsb-release \
    && rm -rf /var/lib/apt/lists/*

RUN echo "shared_preload_libraries = 'timescaledb'" >> /usr/share/postgresql/postgresql.conf.sample

COPY init.sql /docker-entrypoint-initdb.d/10-extensions.sql
COPY 20-app-user.sh /docker-entrypoint-initdb.d/20-app-user.sh

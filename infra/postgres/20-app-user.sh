#!/bin/bash
# Cria o role de aplicacao (nao-superuser, nao-owner) usado pelo NestJS.
# RLS NAO se aplica a superusers nem a owners de tabela — por isso o app
# nunca conecta como o usuario do POSTGRES_USER, e sim como app_user.
set -euo pipefail

APP_DB_USER="${APP_DB_USER:-app_user}"
APP_DB_PASSWORD="${APP_DB_PASSWORD:-app-change-me}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    CREATE ROLE "$APP_DB_USER" LOGIN PASSWORD '$APP_DB_PASSWORD' NOSUPERUSER NOCREATEDB NOCREATEROLE;
    GRANT CONNECT ON DATABASE "$POSTGRES_DB" TO "$APP_DB_USER";
    GRANT USAGE ON SCHEMA public TO "$APP_DB_USER";
EOSQL

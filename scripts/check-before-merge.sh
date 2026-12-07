#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

echo '[1/3] Установка зависимостей из package-lock.json'
npm ci --include=dev

echo '[2/3] Запуск тестов'
npm test

echo '[3/3] Production-сборка приложения'
NEXT_TELEMETRY_DISABLED=1 npm run build

echo 'Предмержевая проверка прошла.'

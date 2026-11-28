---
id: brain-index
title: Карта базы знаний
access: [team]
owner: anna
updated: 2026-11-20
review_by: 2027-05-20
kind: index
---
База знаний компании «Пример». Здесь лежат знания, которые верны минимум несколько недель. Правила приёма: RULES.md.

## Папки

| Папка | Что лежит | Кто пишет | Владелец |
|---|---|---|---|
| company/ | Правила и решения компании | founders | anna |
| sales/ | Процесс продаж и playbook | sales, founders | boris |
| support/ | Процессы поддержки. В support/public/ лежат ответы для клиентов | support, founders. support/public/ также пишет help-writer | vera |
| marketing/ | Бренд, тон, каналы | marketing, founders | dina |
| product/ | Функции и тарифы сервиса «Бронь» | product, founders. product/features/ также пишет team | gleb |
| finance/ | Бюджет и платежи. Заметки закрыты меткой finance | founders | anna |

Колонка «Кто пишет» берётся из roles.yaml. Кто читает заметку, задаёт её метка access, а не папка.

## Права

- roles.yaml: группы, зоны записи и инструменты групп.
- people.yaml: люди, их группы и сервисные роли.

Чтобы изменить права, открой PR. Порядок описан в RULES.md.

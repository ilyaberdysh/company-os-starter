---
id: product-booking-limits
title: Лимиты броней по тарифам
access: [team]
owner: gleb
updated: 2026-11-20
review_by: 2027-05-20
kind: fact
source:
  repo: example-booking
  path: config/plans.yaml
---
Число броней в месяц зависит от тарифа клиента.

| Тариф | Броней в месяц | Площадок |
|---|---|---|
| Старт | [TODO: gleb] | [TODO: gleb] |
| Бизнес | [TODO: gleb] | [TODO: gleb] |

- Лимит считается по календарному месяцу.
- Отменённые брони в лимит не входят.
- Если лимит исчерпан, клиент видит предупреждение. Новые брони не создаются до следующего месяца.

Как проверить: откройте config/plans.yaml в репозитории example-booking. Сверьте числа с таблицей.

"""Тесты линтера базы знаний. Запуск: python3 -m unittest discover -s scripts"""
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import lint_brain  # noqa: E402

ROLES = """groups:
  team:
    write: [product]
  sales:
    write: [sales]
"""

PEOPLE = """people:
  - id: anna
    name: Анна Смирнова
    email: anna@example.com
    groups: [team, sales]
"""

INDEX = """---
id: sales-index
title: Продажи
access: [team]
owner: anna
updated: 2026-11-01
review_by: 2027-05-01
kind: index
---
Описание папки.
"""

DESK = """---
id: sales-desk
title: Стол продаж
access: [sales]
owner: anna
updated: 2026-11-01
review_by: 2027-05-01
kind: desk
---
## Процесс
- [Звонок](playbook/call.md)
"""


def note(access="[sales]", body="Факт о продажах.\n\nКак проверить: открой CRM.\n", updated="2026-11-01", review_by="2027-05-01"):
    access_line = "access: " + access + "\n" if access is not None else ""
    return ("---\nid: sales-call-note\ntitle: Звонок\n" + access_line + "owner: anna\nupdated: " + updated
            + "\nreview_by: " + review_by + "\n---\n" + body)


class LintBrainTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.write("roles.yaml", ROLES)
        self.write("people.yaml", PEOPLE)
        self.write("sales/index.md", INDEX)
        self.write("sales/desk.md", DESK)

    def tearDown(self):
        shutil.rmtree(self.root)

    def write(self, rel, text):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)

    def messages(self):
        return [path + ": " + message for path, message in lint_brain.lint(self.root)]

    def test_valid_note_passes(self):
        self.write("sales/playbook/call.md", note())
        self.assertEqual(self.messages(), [])

    def test_missing_access_fails(self):
        self.write("sales/playbook/call.md", note(access=None))
        self.assertTrue(any("нет обязательного поля access" in m for m in self.messages()))

    def test_unknown_label_fails(self):
        self.write("sales/playbook/call.md", note(access="[partners]"))
        self.assertTrue(any("метки partners нет" in m for m in self.messages()))

    def test_public_mixed_fails(self):
        self.write("sales/playbook/call.md", note(access="[public, team]"))
        self.assertTrue(any("public не смешивается" in m for m in self.messages()))

    def test_review_before_updated_fails(self):
        self.write("sales/playbook/call.md", note(updated="2026-11-01", review_by="2026-10-01"))
        self.assertTrue(any("review_by раньше updated" in m for m in self.messages()))

    def test_fact_without_check_fails(self):
        self.write("sales/playbook/call.md", note(body="Факт без проверки.\n"))
        self.assertTrue(any("Как проверить:" in m for m in self.messages()))

    def test_secret_fails(self):
        header = "-----BEGIN " + "PRIVATE KEY-----"
        self.write("sales/playbook/call.md", note(body=header + "\n\nКак проверить: нет.\n"))
        self.assertTrue(any("похоже на секрет" in m for m in self.messages()))

    def test_foreign_email_fails(self):
        address = "client" + chr(64) + "mail.test.org"
        self.write("sales/playbook/call.md", note(body="Пиши " + address + "\n\nКак проверить: нет.\n"))
        self.assertTrue(any("почта вне" in m for m in self.messages()))

    def test_example_email_passes(self):
        self.write("sales/playbook/call.md", note(body="Пиши sales" + chr(64) + "example.com\n\nКак проверить: нет.\n"))
        self.assertEqual(self.messages(), [])

    def test_people_domain_email_passes(self):
        self.write("people.yaml", PEOPLE.replace("anna" + chr(64) + "example.com", "anna" + chr(64) + "company.test"))
        self.write("sales/playbook/call.md", note(body="Пиши sales" + chr(64) + "company.test\n\nКак проверить: нет.\n"))
        self.assertEqual(self.messages(), [])

    def test_company_os_plan_in_root_is_not_a_note(self):
        self.write("company-os-plan.md", "# План Company OS\n")
        self.assertEqual(self.messages(), [])

    def test_phone_fails(self):
        self.write("sales/playbook/call.md", note(body="Звони +7 900 000 00 00\n\nКак проверить: нет.\n"))
        self.assertTrue(any("похоже на телефон" in m for m in self.messages()))

    def test_extra_file_in_department_root_fails(self):
        self.write("sales/call.md", note())
        self.assertTrue(any(m.startswith("sales/call.md: в корне папки отдела") for m in self.messages()))

    def test_duplicate_id_fails(self):
        self.write("sales/playbook/call.md", note())
        self.write("sales/playbook/call-copy.md", note())
        self.assertTrue(any("уже есть" in m for m in self.messages()))


if __name__ == "__main__":
    unittest.main()

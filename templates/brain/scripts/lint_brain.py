#!/usr/bin/env python3
"""Линтер базы знаний.

Проверяет frontmatter заметок, метки доступа, лимит слов, корень папок отделов,
секреты, почты и телефоны. Правила: RULES.md.

Запуск: python3 scripts/lint_brain.py [корень базы]
Корень по умолчанию: папка над scripts/.
Код возврата: 0 нет ошибок, 1 есть ошибки, 2 нет PyYAML.
Зависимость: PyYAML (python3 -m venv .venv && .venv/bin/pip install pyyaml).
"""
import datetime
import os
import re
import sys

try:
    import yaml
except ImportError:
    sys.stderr.write("Нужен PyYAML: python3 -m venv .venv && .venv/bin/pip install pyyaml\n")
    sys.exit(2)

REQUIRED_FIELDS = ("id", "title", "access", "owner", "updated", "review_by")
KINDS = ("fact", "process", "decision", "glossary", "index", "desk")
NO_WORD_LIMIT_KINDS = ("index", "desk")
ID_RE = re.compile(r"^[a-z0-9-]{6,64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_WORDS = 2000
CHECK_PHRASE = "Как проверить:"
SKIP_DIRS = {"scripts", "schema", "node_modules", "__pycache__"}
ROOT_DOCS = {"README.md", "RULES.md", "AGENTS.md", "CONTRIBUTING.md", "company-os-plan.md"}
DEPARTMENT_ROOT_FILES = ("index.md", "desk.md")
ALLOWED_EMAIL_DOMAIN = "example.com"
FRONTMATTER_RE = re.compile(r"\A---\n(.*?)\n---[ \t]*(?:\n|\Z)(.*)\Z", re.S)

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})")
PHONE_RES = (
    re.compile(r"(?<![\w+])\+\d[\d\s()-]{8,}\d(?!\d)"),
    re.compile(r"(?<![\w-])8[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?![\d-])"),
)
SECRET_PATTERNS = (
    ("ключ API с префиксом sk-", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}")),
    ("токен GitHub", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")),
    ("токен Slack", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("ключ AWS", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("ключ Google API", re.compile(r"\bAIza[0-9A-Za-z_-]{35}")),
    ("ключ Stripe", re.compile(r"\b[rs]k_live_[0-9A-Za-z]{16,}")),
    ("приватный ключ", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("JWT", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("Bearer-токен", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{20,}")),
    ("пароль или токен в явном виде", re.compile(
        r"(?i)\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*[\"']?[^\s\"'<\[]{8,}")),
)


def load_yaml(path):
    with open(path, encoding="utf-8") as handle:
        return yaml.safe_load(handle) or {}


def load_groups(root):
    """Имена групп из roles.yaml. Пустое множество, если файла нет."""
    path = os.path.join(root, "roles.yaml")
    if not os.path.isfile(path):
        return set()
    groups = load_yaml(path).get("groups") or {}
    return set(groups)


def load_people(root):
    """id людей и сервисных ролей из people.yaml. None, если файла нет."""
    path = os.path.join(root, "people.yaml")
    if not os.path.isfile(path):
        return None
    return {str(person.get("id")) for person in load_yaml(path).get("people") or [] if isinstance(person, dict)}


def as_text(value):
    if isinstance(value, (datetime.date, datetime.datetime)):
        return value.isoformat()[:10]
    return "" if value is None else str(value)


def load_email_domains(root):
    """Домены почт, которые можно писать в заметках: example.com и домены людей из people.yaml."""
    path = os.path.join(root, "people.yaml")
    domains = {ALLOWED_EMAIL_DOMAIN}
    if os.path.isfile(path):
        for person in load_yaml(path).get("people") or []:
            email = str(person.get("email") or "") if isinstance(person, dict) else ""
            if "@" in email:
                domains.add(email.rsplit("@", 1)[1].lower())
    return domains


def find_sensitive(text, email_domains=(ALLOWED_EMAIL_DOMAIN,)):
    """Список сообщений о секретах, чужих почтах и телефонах в тексте."""
    found = []
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            found.append("похоже на секрет: " + label + ". Убери значение, ключи хранятся только в шлюзе")
    for match in EMAIL_RE.finditer(text):
        if match.group(1).lower() not in email_domains:
            found.append("почта вне @" + ", @".join(sorted(email_domains)) + ": " + match.group(0) + ". Пиши id, а не почту")
    for pattern in PHONE_RES:
        for match in pattern.finditer(text):
            found.append("похоже на телефон: " + match.group(0).strip() + ". Не пиши телефоны в базу")
    return found


def check_note(rel, text, groups, people, email_domains=(ALLOWED_EMAIL_DOMAIN,)):
    """Возвращает (ошибки, id) одной заметки. rel: путь от корня базы через "/"."""
    errors = find_sensitive(text, email_domains)
    match = FRONTMATTER_RE.match(text.replace("\r\n", "\n"))
    if not match:
        return ["нет frontmatter: файл начинается с --- и полей заметки"] + errors, ""
    try:
        fields = yaml.safe_load(match.group(1)) or {}
    except yaml.YAMLError as error:
        return ["frontmatter не разбирается как YAML: " + str(error).split("\n")[0]] + errors, ""
    if not isinstance(fields, dict):
        return ["frontmatter должен быть набором полей"] + errors, ""
    body = match.group(2)

    for field in REQUIRED_FIELDS:
        if field not in fields or fields[field] in (None, "", []):
            errors.append("нет обязательного поля " + field)

    note_id = as_text(fields.get("id"))
    if note_id and not ID_RE.match(note_id):
        errors.append("id: только a-z, 0-9 и дефис, 6–64 символа")

    if "title" in fields and not isinstance(fields["title"], str):
        errors.append("title: строка")

    access = fields.get("access")
    if access is not None:
        if not isinstance(access, list) or not all(isinstance(label, str) for label in access):
            errors.append("access: список меток, например [team]")
        else:
            allowed = {"public"} | groups
            for label in access:
                if label not in allowed:
                    errors.append("access: метки " + label + " нет. Допустимы public и группы из roles.yaml")
            if "public" in access and len(access) > 1:
                errors.append("access: public не смешивается с другими метками")

    owner = as_text(fields.get("owner"))
    if owner and people is not None and owner not in people:
        errors.append("owner: " + owner + " нет в people.yaml")

    dates = {}
    for field in ("updated", "review_by"):
        value = as_text(fields.get(field))
        if not value:
            continue
        if not DATE_RE.match(value):
            errors.append(field + ": формат ГГГГ-ММ-ДД")
            continue
        try:
            dates[field] = datetime.date.fromisoformat(value)
        except ValueError:
            errors.append(field + ": такой даты нет")
    if len(dates) == 2 and dates["review_by"] < dates["updated"]:
        errors.append("review_by раньше updated")

    kind = fields.get("kind", "fact")
    if kind not in KINDS:
        errors.append("kind: одно из " + ", ".join(KINDS))

    source = fields.get("source")
    if source is not None:
        valid = isinstance(source, dict) and (source.get("url") or (source.get("repo") and source.get("path")))
        if not valid:
            errors.append("source: {url} или {repo, path}")

    if kind == "fact" and CHECK_PHRASE not in body:
        errors.append("kind: fact требует строку «" + CHECK_PHRASE + "» в теле")

    words = len(re.findall(r"\S+", body))
    if kind not in NO_WORD_LIMIT_KINDS and words > MAX_WORDS:
        errors.append("тело " + str(words) + " слов, лимит " + str(MAX_WORDS) + ". Раздели заметку")

    parts = rel.split("/")
    name = parts[-1]
    in_department_root = len(parts) == 2
    if in_department_root and name == "index.md" and kind != "index":
        errors.append("index.md в корне папки отдела должен иметь kind: index")
    if in_department_root and name == "desk.md" and kind != "desk":
        errors.append("desk.md должен иметь kind: desk")
    if kind == "desk" and not (in_department_root and name == "desk.md"):
        errors.append("kind: desk лежит только в <папка отдела>/desk.md")
    if kind == "desk" and isinstance(access, list) and "public" in access:
        errors.append("у стола отдела не бывает access: public")
    return errors, note_id


def lint(root):
    """Проверяет базу. Возвращает список (путь, сообщение), отсортированный по пути."""
    report = []
    groups = load_groups(root)
    if not groups:
        report.append(("roles.yaml", "нет файла или раздела groups"))
    people = load_people(root)
    email_domains = load_email_domains(root)
    if people is None:
        report.append(("people.yaml", "нет файла"))
    seen_ids = {}
    departments = set()
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        rel_dir = "" if rel_dir == "." else rel_dir
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and not (rel_dir == "" and d in SKIP_DIRS))
        if rel_dir and "/" not in rel_dir:
            departments.add(rel_dir)
        for filename in sorted(filenames):
            if filename.startswith("."):
                continue
            rel = rel_dir + "/" + filename if rel_dir else filename
            depth = rel.count("/")
            if depth == 1 and filename not in DEPARTMENT_ROOT_FILES:
                report.append((rel, "в корне папки отдела лежат только index.md и desk.md. Перенеси файл в подпапку, например "
                               + rel_dir + "/<тема>/" + filename))
                continue
            if not filename.endswith(".md") or (depth == 0 and filename in ROOT_DOCS):
                continue
            with open(os.path.join(dirpath, filename), encoding="utf-8") as handle:
                text = handle.read()
            errors, note_id = check_note(rel, text, groups, people, email_domains)
            if note_id:
                if note_id in seen_ids:
                    errors.append("id " + note_id + " уже есть в " + seen_ids[note_id])
                else:
                    seen_ids[note_id] = rel
            report.extend((rel, message) for message in errors)
    for department in sorted(departments):
        if not os.path.isfile(os.path.join(root, department, "index.md")):
            report.append((department + "/", "нет index.md с описанием папки"))
    return sorted(report, key=lambda item: item[0])


def main(argv):
    root = argv[1] if len(argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if not os.path.isdir(root):
        sys.stderr.write("нет папки: " + root + "\n")
        return 2
    report = lint(root)
    for path, message in report:
        print(path + ": " + message)
    if report:
        print("Ошибок: " + str(len(report)), file=sys.stderr)
        return 1
    print("Ошибок нет")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

// Точка расширения: вызов модели. Заглушка работает без модели и без ключей, чтобы пример можно было запустить и проверить.
// Чтобы подключить модель, замените тело на вызов своего API. Адрес API модели должен быть в списке разрешённых адресов (agents/README.md).
//
// role "writer": вернуть новый текст заметки целиком (без frontmatter).
// role "observer": вернуть строку, которая начинается с «ок», если правка допустима, иначе причину отказа.
export async function callModel({ role, task, note, before, after }) {
  if (role === "observer") return "ок";
  return `${note.content.trimEnd()}\n\n${task.instruction}\n`;
}

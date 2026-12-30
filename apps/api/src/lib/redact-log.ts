/** アクセスログから OAuth の認可コードと state を落とす */
export function redactOAuthQuery(message: string): string {
  return message.replace(/(\/api\/auth\/callback\/google)\?\S*/, '$1');
}

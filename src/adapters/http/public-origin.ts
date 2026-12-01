export function parseHttpsOrigin(value: string, name: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(name + " 必须为有效的 HTTPS 来源。");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(name + " 只能包含 HTTPS 协议、主机和端口。");
  }
  return url;
}

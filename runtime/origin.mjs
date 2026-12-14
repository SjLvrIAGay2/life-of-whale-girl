export function siteOrigin(value,requireHttps=false) {
  const url=URL.parse(value);
  if(!url || !(url.protocol==="https:" || (!requireHttps && url.protocol==="http:")) ||
    url.username || url.password || url.pathname!=="/" || url.search || url.hash)
    throw Error("WHALE_ORIGIN 必须是"+(requireHttps?" HTTPS":" HTTP 或 HTTPS")+" 网站根地址");
  return url.origin;
}

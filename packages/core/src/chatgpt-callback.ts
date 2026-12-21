const callbackAddress = '127.0.0.1:1455/auth/callback';
export const chatgptRedirect = 'http://' + callbackAddress;

function singleParam(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

export function parseChatGPTCallback(input: string, expectedState: string | null, clientId?: string | null): { url: URL } | { error: string } {
  const text = input.trim();
  // Some browser address bars leave off http:// when copying.
  const url = URL.parse(text.startsWith(callbackAddress + '?') ? 'http://' + text : text);
  const registered = clientId && clientId !== 'dynamic_agent_client' ? clientId : undefined;
  const supplied = url?.searchParams.has('client_id') ? singleParam(url, 'client_id') : registered;
  if (!url || url.origin + url.pathname !== chatgptRedirect || url.username || url.password || url.hash ||
      url.searchParams.has('error') || !singleParam(url, 'code')?.trim() || !supplied || supplied.trim() !== supplied ||
      supplied === 'dynamic_agent_client' || (registered && registered !== supplied) ||
      (url.searchParams.has('iss') && singleParam(url, 'iss') !== 'https://auth.openai.com') ||
      !singleParam(url, 'state')) {
    return { error: 'Copy the entire address starting with 127.0.0.1:1455 from the tab that opens after approval.' };
  }
  if (singleParam(url, 'state') !== expectedState) {
    return { error: 'That address belongs to another sign-in. Copy the address from the OpenAI tab for this attempt.' };
  }
  return { url };
}

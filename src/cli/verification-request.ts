import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** The host trial can take 55 minutes once it starts, after any wait for a machine. Node fetch's header deadline
 * is shorter, so this request uses HTTP directly; the server's limit, counted from the start (GY-5794), bounds it. */
export function verificationRequest(url: string, request: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
  return new Promise((resolve, reject) => {
    let receivedHeaders = false;
    const fail = (error: Error) => reject(receivedHeaders ? error : new TypeError('fetch failed', { cause: error }));
    const req = (new URL(url).protocol === 'https:' ? httpsRequest : httpRequest)(url, request, res => {
      receivedHeaders = true;
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('error', fail);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    });
    req.on('error', fail);
    req.end(request.body);
  });
}

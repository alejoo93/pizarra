/**
 * ¿Unos bytes son de verdad una imagen de ese tipo? Mirando su FIRMA (sus
 * primeros bytes), no lo que dice quien la manda. PURO y sin imports: lo usan la
 * ruta de subir imágenes (`app/api/pizarras/[id]/imagenes`), el guardado del
 * navegador y el programa del MCP (`mcp/imagenes.mjs`, Plan 18).
 */

/** ¿Los primeros bytes son de ese tipo de imagen? */
export function firmaValida(tipo: string, b: Uint8Array): boolean {
  const empieza = (...firma: number[]) => firma.every((x, i) => b[i] === x);
  const texto = (desde: number, t: string) => [...t].every((c, i) => b[desde + i] === c.charCodeAt(0));
  switch (tipo) {
    case "image/png":
      return empieza(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return empieza(0xff, 0xd8, 0xff);
    case "image/gif":
      return texto(0, "GIF8");
    case "image/webp":
      return texto(0, "RIFF") && texto(8, "WEBP");
    case "image/avif":
      return texto(4, "ftyp");
    case "image/bmp":
      return texto(0, "BM");
    case "image/x-icon":
    case "image/vnd.microsoft.icon":
      return empieza(0x00, 0x00, 0x01, 0x00);
    case "image/svg+xml":
      return true; // texto: se sirve «encerrado» (sin ejecutar nada)
    default:
      return false;
  }
}

/** Excalidraw puede reducir un GIF a PNG conservando el tipo del archivo original. */
export async function tipoParaSubirImagen(tipo: string, bytes: Blob): Promise<string> {
  if (tipo !== "image/gif") return tipo;
  const firma = new Uint8Array(await bytes.slice(0, 8).arrayBuffer());
  return firmaValida("image/png", firma) ? "image/png" : tipo;
}

/**
 * El tipo de una imagen por sus bytes (png, jpeg, gif, webp o svg), o `null` si
 * no es ninguna de esas. El SVG, por su texto: empieza (tras espacios, la
 * declaración XML o comentarios) por `<svg`.
 */
export function tipoDeImagen(b: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/svg+xml" | null {
  for (const t of ["image/png", "image/jpeg", "image/gif", "image/webp"] as const) if (b.length >= 12 && firmaValida(t, b)) return t;
  // (el GIF se reconoce, pero el MCP no lo acepta: al reducirlo sale un PNG que la subida rechaza)
  const principio = new TextDecoder().decode(b.subarray(0, 2048)).replace(/^﻿/, "");
  const sinCabecera = principio.replace(/^\s*(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*/i, "");
  return /^<svg[\s>]/i.test(sinCabecera) ? "image/svg+xml" : null;
}

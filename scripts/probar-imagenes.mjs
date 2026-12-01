import assert from "node:assert/strict";
import { test } from "node:test";
import { firmaValida, tipoParaSubirImagen } from "../lib/imagenes.ts";

test("la subida de un GIF reducido como PNG declara la firma real", async () => {
  const datos = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  const bytes = await (await fetch(`data:image/gif;base64,${datos}`)).blob();
  assert.equal(bytes.type, "image/gif");
  const tipo = await tipoParaSubirImagen(bytes.type, bytes);
  assert.equal(tipo, "image/png");
  assert.equal(firmaValida(tipo, new Uint8Array(await bytes.arrayBuffer())), true);
});

test("la subida conserva el tipo de un GIF real y el de los demás formatos", async () => {
  const gif = await (await fetch("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")).blob();
  assert.equal(await tipoParaSubirImagen(gif.type, gif), "image/gif");
  const svg = new Blob(["<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"], { type: "image/svg+xml" });
  assert.equal(await tipoParaSubirImagen(svg.type, svg), "image/svg+xml");
});

test("una carga sin firma PNG no se declara PNG por estar etiquetada como GIF", async () => {
  const bytes = new Blob(["datos inválidos"], { type: "image/gif" });
  const tipo = await tipoParaSubirImagen(bytes.type, bytes);
  assert.equal(tipo, "image/gif");
  assert.equal(firmaValida(tipo, new Uint8Array(await bytes.arrayBuffer())), false);
});

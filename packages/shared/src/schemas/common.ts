import { z } from "zod";

/**
 * Identificador de nó/aresta/workflow.
 * Restrito para poder ser usado com segurança em expressões de interpolação
 * (`{{step_1.data.price}}`): começa com letra, depois letras, dígitos, `_` ou `-`.
 */
export const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const IdentifierSchema = z
  .string()
  .regex(IDENTIFIER_PATTERN, {
    message: "Identificador inválido: use até 64 caracteres, começando com letra (letras, dígitos, '_' ou '-')",
  });

export const PositionSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

export type Position = z.infer<typeof PositionSchema>;

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const HttpMethodSchema = z.enum(HTTP_METHODS);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

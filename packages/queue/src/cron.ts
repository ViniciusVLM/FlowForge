import { CronExpressionParser } from "cron-parser";
import { err, ok, type Result, type Workflow } from "@flowforge/shared";
import type { CronSchedule } from "./ports.js";

export interface CronIssue {
  readonly nodeId: string;
  readonly expression: string;
  readonly message: string;
}

const isValidTimezone = (timezone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

/**
 * Validação SEMÂNTICA de cron (a estrutural está no schema): usa o mesmo parser
 * do BullMQ, então o que passa aqui é aceito pelo agendador.
 * Retorna o próximo disparo, útil para mostrar ao usuário.
 */
export const parseCron = (expression: string, timezone?: string, from: Date = new Date()): Result<Date, string> => {
  if (timezone !== undefined && !isValidTimezone(timezone)) return err(`Fuso horário desconhecido: "${timezone}"`);
  try {
    const parsed = CronExpressionParser.parse(expression, { currentDate: from, ...(timezone === undefined ? {} : { tz: timezone }) });
    return ok(parsed.next().toDate());
  } catch (error) {
    return err(`Expressão cron inválida "${expression}": ${error instanceof Error ? error.message : String(error)}`);
  }
};

/** Id determinístico do agendamento: um por nó `trigger.cron`. Usa "." (proibido em ids de nó). */
export const cronScheduleId = (workflowId: string, triggerId: string): string => `cron.${workflowId}.${triggerId}`;

export const cronSchedulesOf = (workflow: Workflow): CronSchedule[] =>
  workflow.nodes.flatMap((node) =>
    node.type === "trigger.cron"
      ? [
          {
            id: cronScheduleId(workflow.id, node.id),
            workflowId: workflow.id,
            triggerId: node.id,
            expression: node.config.expression,
            ...(node.config.timezone === undefined ? {} : { timezone: node.config.timezone }),
          },
        ]
      : [],
  );

/** Valida todos os gatilhos cron de um workflow, acumulando os problemas. */
export const validateCronTriggers = (workflow: Workflow): CronIssue[] =>
  cronSchedulesOf(workflow).flatMap((schedule) => {
    const parsed = parseCron(schedule.expression, schedule.timezone);
    return parsed.ok ? [] : [{ nodeId: schedule.triggerId, expression: schedule.expression, message: parsed.error }];
  });

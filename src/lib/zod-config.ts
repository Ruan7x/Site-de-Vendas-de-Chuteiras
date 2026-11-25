import { z } from "zod";

// A política de segurança (CSP) do site proíbe código gerado em tempo de execução (eval/new Function).
// Sem isto, o zod testa esse recurso ao criar as regras de validação e o navegador registra um bloqueio.
// Este arquivo é importado primeiro em main.tsx, antes de qualquer regra ser criada.
z.config({ jitless: true });

# Correções do review do indexador

## Objetivo

Resolver os achados da revisão de `e8efc19` sobre ativação, limpeza, filtro de arquivos e preparação do pacote do Papão Mode.

## Critérios de aceitação

- [x] Serializar operações por pasta e bloquear novas operações ao desativar o plugin.
- [x] Compartilhar a limpeza pendente entre instâncias do mesmo vault e preservar métodos instalados por outros componentes.
- [x] Encerrar avisos e temporizadores ao desativar. Tratar caminhos ausentes, arquivos sem extensão e exclusões de entradas já registradas.
- [x] Ajustar os comandos de build, os metadados e a publicação da documentação.
- [x] Rodar as verificações locais e pedir nova revisão estática ao Gemini 4 Neon High.

## Validação

Passaram 194 testes, TypeScript, ESLint, Prettier, a verificação das 532 regras e o build de produção em `dist/`. O JavaScript gerado passou em `node --check`.

O Neon High confirmou as correções de ciclo de vida e de limpeza. A conferência final dos ajustes de caminhos, remoção de entradas e resolução do TypeScript não encontrou regressões concretas. A desativação e reativação, as notificações e os callbacks internos do adaptador ainda precisam de validação em um vault real do Obsidian.

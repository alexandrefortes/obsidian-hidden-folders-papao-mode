# Primeira versão do Hidden Folders Papão Mode

## Objetivo

Criar um fork independente do Hidden Folders Access 2.2.1 e corrigir as duas falhas registradas no parecer do projeto original.

## Escopo e aceitação

- [x] Clonar o commit upstream `241d5ca53814841149f14cd6010c0fedc37a1236` e configurar os remotos.
- [x] Usar identidade e dados próprios no Obsidian. Preservar a licença e o crédito upstream.
- [x] Percorrer diretórios sem extensão e excluir arquivos sem extensão, inclusive nomes com ponto inicial. Preservar formatos permitidos, eventos válidos e a remoção de entradas antigas.
- [x] Bloquear novas indexações na desativação e limpar operações pendentes, observadores e entradas. A atualização de configurações deve convergir quando houver trabalho em curso.
- [x] Validar com testes locais, typecheck, lint e build para desktop. Registrar o limite da verificação sem vault real.

## Validação

Os 184 testes passaram. TypeScript, ESLint, Prettier e a verificação das regras do projeto passaram. O build de produção gerou os arquivos em `dist/`, e o JavaScript passou em `node --check`. Os testes usam um adaptador simulado. O comportamento da interface ainda precisa ser validado no Obsidian.

## Polaris 0.1.0-beta.34

- O OCR tenta recuperar linhas detectadas que ficaram sem texto, usando recortes locais e um limite por capítulo. O diagnóstico mostra quantos recortes foram analisados e quantas linhas foram reconhecidas.
- O ML Kit considera falas vizinhas mesmo na divisão entre lotes. O glossário mantém nomes e títulos na grafia original quando não há uma referência da obra em português. A retradução manual usa as falas vizinhas sem alterá-las.
- A coleta avançada diferencia texto detectado, traduzido e ajustado ao balão no leitor.
- A notificação de vários títulos foi reunida em um resumo. O leitor avisa quando uma edição em português falha e o mesmo capítulo abre em inglês.

Para comparar capítulos já traduzidos, gere novamente a tradução. A verificação física no Galaxy A12 e no S20 FE está pendente.

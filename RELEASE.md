# BRASA — release

Publica uma versão nova no GitHub Releases e atualiza o `version.json` que o app consulta.

## uma vez só

```powershell
gh auth login          # escolha GitHub.com > HTTPS > login pelo navegador
```

depois, na pasta do projeto:

```powershell
git remote add origin https://github.com/SEU-USUARIO/BRASA.git
git push -u origin main
```

## a cada versão

```powershell
tools\release-git.ps1 1.0.1 "corrige player e adiciona idioma"
```

o script faz, em ordem:

1. atualiza `package.json` (version) — o `sync-www` injeta no APK
2. roda `tools\release.cmd` (manifesto → índice → www → gradle → apk)
3. copia o APK para `dist\BRASA-<versao>.apk`
4. grava `data/version.json` com a versão nova e a URL do release
5. commit + tag `v<versao>` + push
6. `gh release create` anexando o APK
7. devolve a URL do release

## como o app percebe

- o APK carrega a versão no `<meta name="app-version">`
- ao abrir (e no botão **Verificar atualizações**), o app busca `data/version.json` no servidor
- se a versão de lá for maior, aparece a barra **Atualização disponível · x.y.z**
- o botão **Atualizar** abre o release (download do APK) no navegador do sistema
- o **×** dispensa aquela versão (`brasa.skipUpdate`)

> o `version.json` pode apontar para o GitHub (raw do repo) em vez do servidor local —
> basta trocar a URL no `checkUpdate()` quando o repo estiver publicado.

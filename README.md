# mes photos (termux)

un petit script python, `photos.py`, pour trier et classer les photos de ton téléphone android depuis termux. rien n'est envoyé sur internet : tout reste sur le téléphone.

le dépôt contient 3 fichiers, à garder dans le même dossier :

- `photos.py` : le scan des photos, l'index, les étiquettes et le serveur local.
- `page.html` : la page web (en français, gros boutons, bleu et pastel).
- `app.js` : le script de la page (onglets, recherche, tri, étiquetage).

## ce que fait le script

- il scanne les photos de `/sdcard/DCIM`, `/sdcard/Pictures`, `/sdcard/Download` et des dossiers d'images whatsapp, telegram et snapchat s'ils existent.
- il lit la date de prise de vue dans l'exif des photos jpeg (sinon il prend la date du fichier) et note le dossier d'origine.
- il écrit un index json : `~/mes-photos/index.json`.
- il lance un petit serveur local sur `http://127.0.0.1:8080` avec une page en français, à ouvrir dans chrome.
- les étiquettes (personnes, catégories, mots libres) sont dans `~/mes-photos/etiquettes.json`, à côté de l'index, jamais dans le dossier des photos. une copie de secours `etiquettes.json.bak` est gardée à chaque enregistrement.
- il ne supprime rien, ne déplace rien et ne modifie aucune photo : la galerie est lue seulement.
- il ne reconnaît pas les visages tout seul (ce n'est pas fiable sans modèle d'intelligence artificielle). le classement est fait par toi : coche des photos, puis ajoute personnes, catégories ou mots en lot. pour aller vite, la page propose des suggestions d'après le dossier et le nom du fichier, un filtre par dossier, et un tri par date.

si pillow est installé, le script fabrique des vignettes légères (dans `~/mes-photos/vignettes/`). sinon il sert les images d'origine, sans les copier.

## installation dans termux (une fois)

```bash
pkg update
pkg install python git
termux-setup-storage
git clone https://github.com/mickeywillis20-hue/mes-photos-termux ~/mes-photos-termux
```

optionnel, pour des vignettes plus légères (l'installation peut prendre quelques minutes) :

```bash
pip install pillow
```

autre façon, sans git (les 3 fichiers d'un coup) :

```bash
pkg install python
termux-setup-storage
mkdir -p ~/mes-photos-termux
cd ~/mes-photos-termux
curl -L -O https://raw.githubusercontent.com/mickeywillis20-hue/mes-photos-termux/main/photos.py
curl -L -O https://raw.githubusercontent.com/mickeywillis20-hue/mes-photos-termux/main/page.html
curl -L -O https://raw.githubusercontent.com/mickeywillis20-hue/mes-photos-termux/main/app.js
```

## lancer

```bash
python ~/mes-photos-termux/photos.py
```

le script scanne les photos (la première fois, ça peut prendre une ou deux minutes), puis affiche :

```
serveur pret : http://127.0.0.1:8080
```

ouvre chrome sur le téléphone et tape l'adresse `http://127.0.0.1:8080`. si `termux-open-url` est installé, le script essaie aussi d'ouvrir chrome tout seul.

pour arrêter : reviens dans termux et appuie sur `ctrl+c` (la touche ctrl est au-dessus du clavier termux, avec la flèche vers le bas à gauche).

## retrouver de nouvelles photos

relance simplement la même commande :

```bash
python ~/mes-photos-termux/photos.py
```

le scan est fait automatiquement au démarrage du serveur : tu n'as pas de commande séparée à lancer. il ajoute les nouvelles photos à l'index. les photos déjà classées gardent leurs étiquettes, et les photos disparues du téléphone sont retirées de l'index (leurs étiquettes sont conservées).

le scan est léger : il ne relit que les dossiers nouveaux ou dont la date de modification a changé (par exemple quand une photo y a été ajoutée ou retirée). les autres dossiers sont repris du dernier index, sans relire les photos. le script l'indique à la fin du scan, par exemple : `scan leger : 1 dossier(s) relu(s), 4 dossier(s) inchange(s) repris sans relire les photos.`

si tu as modifié une photo sur place sans changer son nom ni son dossier, ou si tu veux être sûr que tout est relu, force un scan complet :

```bash
python ~/mes-photos-termux/photos.py --full-scan
```

## options utiles

```bash
python ~/mes-photos-termux/photos.py --port 8081          # si le port 8080 est déjà utilisé
python ~/mes-photos-termux/photos.py --scan-only          # scanner sans lancer la page
python ~/mes-photos-termux/photos.py --full-scan          # relire tous les dossiers, même ceux qui n'ont pas changé
python ~/mes-photos-termux/photos.py --roots /sdcard/DCIM --roots /sdcard/Pictures
python ~/mes-photos-termux/photos.py --data-dir ~/mes-photos
python ~/mes-photos-termux/photos.py --no-open            # ne pas ouvrir chrome tout seul
```

## sauvegarde et restauration

dans la page, bouton « sauvegarde » :

- « télécharger la sauvegarde » enregistre un fichier json avec les personnes, les catégories, les mots et le classement de chaque photo.
- « restaurer depuis un fichier » remet ce classement en place (les photos ne sont ni copiées, ni déplacées, ni supprimées).

garde aussi une copie du dossier `~/mes-photos` si tu veux être tranquille (par exemple dans ton google drive) :

```bash
cp -r ~/mes-photos ~/storage/shared/Documents/mes-photos-sauvegarde
```

## les onglets de la page

- **toutes** : toutes les photos de l'index.
- **famille** : les photos où au moins une personne est cochée.
- **personnes** : une vignette par personne (avec sa photo, son nombre de photos), plus « ajouter une personne » et « renommer ». touche une personne pour voir ses photos.
- **filles** / **garçons** : les photos où au moins une personne marquée fille (ou garçon) est cochée.
- **tes catégories** : vacances, école, jardin, noël... créées avec le bouton « + catégorie » (renommer et supprimer se font dans la même fenêtre).
- la recherche par mot cherche dans les noms des personnes, des catégories, les mots libres, le dossier et le nom du fichier.
- le filtre de période : choisis une date « du » et une date « au », ou touche un raccourci (« cette année », « l'an dernier », « ce mois-ci ») ou choisis un mois précis (par exemple juillet 2024). la période se combine avec l'onglet, le dossier et la recherche par mot. les photos sans date sont masquées quand une période est active.
- le tri se fait par date de la photo, date d'ajout, personne, catégorie ou dossier.

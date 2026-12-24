export const portfolioEn = {
  "instagram.title": "Import from Instagram",
  "instagram.lead":
    "Copy photos from the salon's Instagram professional account. Each import becomes a private draft; publish it only after confirming permission from everyone shown.",
  "instagram.token": "Instagram access token",
  "instagram.tokenHint":
    "Long-lived token of the salon's professional account (Instagram API with Instagram Login). It is stored encrypted and renewed automatically.",
  "instagram.link": "Link account",
  "instagram.linked": "Linked account: {username}",
  "instagram.unlink": "Unlink",
  "instagram.askOwner": "Ask the owner to link the salon's Instagram account.",
  "instagram.empty": "This account has no photos to import.",
  "instagram.noCaption": "No caption",
  "instagram.import": "Import",
  "instagram.importDraft": "Import as private draft",
  "instagram.draftNotice":
    "The photo is reduced and stored without metadata. It stays private until you publish it.",
  "instagram.imported": "Imported as a private draft",
  "instagram.cancel": "Cancel",
  "instagram.newer": "Newer posts",
  "instagram.older": "Older posts",
  "portfolio.changed":
    "This portfolio photo changed or its upload already exists. Close and reload before reviewing another change.",
  "portfolio.title": "Portfolio",
  "portfolio.lead":
    "Show finished work with explicit permission. Uploads stay private until reviewed and published.",
  "portfolio.publicLead":
    "A selection of work shared by the salon. Each treatment and result is individual.",
  "portfolio.empty": "No published work yet",
  "portfolio.draftsEmpty": "Start with a private photo draft",
  "portfolio.add": "Add portfolio photo",
  "portfolio.edit": "Review portfolio photo",
  "portfolio.file": "Photo file",
  "portfolio.fileHint":
    "JPEG, PNG or WebP, up to 15 MiB. The image is reduced and metadata is removed before storage.",
  "portfolio.caption": "Caption",
  "portfolio.alt": "Image description",
  "portfolio.altHint":
    "Describe what is visible for people who cannot see the image. Do not add private personal details.",
  "portfolio.service": "Treatment (optional)",
  "portfolio.noService": "No treatment selected",
  "portfolio.draft": "Private draft",
  "portfolio.published": "Published",
  "portfolio.save": "Save private draft",
  "portfolio.publish": "Publish reviewed photo",
  "portfolio.unpublish": "Unpublish photo",
  "portfolio.confirm":
    "I have permission from everyone shown and the rights to publish this photo and caption on the public salon website.",
  "portfolio.rights":
    "Private client-photo storage permission does not authorize public publication. Review the image, caption and description. Visitors can copy published work; unpublishing cannot remove their copies.",
  "portfolio.edits":
    "Saving metadata changes withdraws any current publication. Save the draft before confirming publication of its new content.",
  "portfolio.remove": "Erase portfolio photo",
  "portfolio.removeBody":
    "This erases the stored image, caption, description and treatment link. The upload receipt remains and cannot restore the photo. Copies already made by visitors are outside this application.",
  "portfolio.reload": "Reload portfolio",
  "portfolio.more": "More work",
  "portfolio.book": "Book this treatment",
  "portfolio.open": "View: {caption}",
  "portfolio.saved": "Portfolio saved",
  "portfolio.fileError":
    "This image could not be prepared. Choose a supported file within the size limit.",
  "portfolio.imageError": "The image could not be loaded. Reload to check its current publication.",
  "portfolio.capacity": "{count} of {limit} images stored",
} as const;
export const portfolioEsES: Record<keyof typeof portfolioEn, string> = {
  "instagram.title": "Importar desde Instagram",
  "instagram.lead":
    "Copia fotos de la cuenta profesional de Instagram del centro. Cada importación queda como borrador privado; publícala solo después de confirmar el permiso de todas las personas que aparecen.",
  "instagram.token": "Token de acceso de Instagram",
  "instagram.tokenHint":
    "Token de larga duración de la cuenta profesional del centro (API de Instagram con inicio de sesión de Instagram). Se guarda cifrado y se renueva automáticamente.",
  "instagram.link": "Vincular cuenta",
  "instagram.linked": "Cuenta vinculada: {username}",
  "instagram.unlink": "Desvincular",
  "instagram.askOwner": "Pide a la propiedad que vincule la cuenta de Instagram del centro.",
  "instagram.empty": "Esta cuenta no tiene fotos para importar.",
  "instagram.noCaption": "Sin texto",
  "instagram.import": "Importar",
  "instagram.importDraft": "Importar como borrador privado",
  "instagram.draftNotice":
    "La foto se reduce y se guarda sin metadatos. Sigue siendo privada hasta que la publiques.",
  "instagram.imported": "Importada como borrador privado",
  "instagram.cancel": "Cancelar",
  "instagram.newer": "Publicaciones más recientes",
  "instagram.older": "Publicaciones anteriores",
  "portfolio.changed":
    "La foto del portfolio ha cambiado o su subida ya existe. Cierra y recarga antes de revisar otro cambio.",
  "portfolio.title": "Portfolio",
  "portfolio.lead":
    "Muestra trabajos terminados con permiso explícito. Las subidas son privadas hasta revisarlas y publicarlas.",
  "portfolio.publicLead":
    "Una selección de trabajos compartidos por el salón. Cada tratamiento y resultado es individual.",
  "portfolio.empty": "Todavía no hay trabajos publicados",
  "portfolio.draftsEmpty": "Empieza con un borrador de foto privado",
  "portfolio.add": "Añadir foto al portfolio",
  "portfolio.edit": "Revisar foto del portfolio",
  "portfolio.file": "Archivo de foto",
  "portfolio.fileHint":
    "JPEG, PNG o WebP, hasta 15 MiB. Se reduce la imagen y se eliminan los metadatos antes de guardarla.",
  "portfolio.caption": "Pie de foto",
  "portfolio.alt": "Descripción de la imagen",
  "portfolio.altHint":
    "Describe lo que se ve para quien no pueda ver la imagen. No incluyas datos personales privados.",
  "portfolio.service": "Tratamiento (opcional)",
  "portfolio.noService": "Sin tratamiento seleccionado",
  "portfolio.draft": "Borrador privado",
  "portfolio.published": "Publicada",
  "portfolio.save": "Guardar borrador privado",
  "portfolio.publish": "Publicar foto revisada",
  "portfolio.unpublish": "Retirar publicación",
  "portfolio.confirm":
    "Tengo el permiso de todas las personas que aparecen y los derechos para publicar esta foto y su texto en la web pública del salón.",
  "portfolio.rights":
    "El permiso para guardar fotos privadas de la clientela no autoriza su publicación. Revisa la imagen, el pie y la descripción. Los visitantes pueden copiar los trabajos publicados; retirarlos no borra esas copias.",
  "portfolio.edits":
    "Guardar cambios en los textos retira la publicación actual. Guarda el borrador antes de confirmar la publicación del contenido nuevo.",
  "portfolio.remove": "Borrar foto del portfolio",
  "portfolio.removeBody":
    "Se borran la imagen guardada, el pie, la descripción y el enlace al tratamiento. Se conserva el registro de subida, que no permite restaurar la foto. Las copias que ya tengan los visitantes quedan fuera de esta aplicación.",
  "portfolio.reload": "Recargar portfolio",
  "portfolio.more": "Más trabajos",
  "portfolio.book": "Reservar este tratamiento",
  "portfolio.open": "Ver: {caption}",
  "portfolio.saved": "Portfolio guardado",
  "portfolio.fileError":
    "No se ha podido preparar la imagen. Elige un archivo compatible dentro del límite de tamaño.",
  "portfolio.imageError":
    "No se ha podido cargar la imagen. Recarga para comprobar si sigue publicada.",
  "portfolio.capacity": "{count} de {limit} imágenes guardadas",
};

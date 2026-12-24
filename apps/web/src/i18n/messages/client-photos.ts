export const clientPhotosEn = {
  "clientPhotos.title": "Private photos",
  "clientPhotos.add": "Add private photo",
  "clientPhotos.details": "Photo details",
  "clientPhotos.description":
    "Private client record. Photos are visible to team members with client-directory access.",
  "clientPhotos.private":
    "{count} of {limit} photos. These images are kept out of the public portfolio.",
  "clientPhotos.empty": "No private photos yet.",
  "clientPhotos.capacity":
    "Photo storage is full. Keep up to 20 photos per client and 2,000 for the salon. Remove unused photos before adding more.",
  "clientPhotos.open": "Open photo: {caption}",
  "clientPhotos.file": "Choose photo",
  "clientPhotos.formats":
    "JPEG, PNG or WebP up to 15 MiB. Photos are resized and location metadata is removed before storage. Only the still image shown in the preview is saved.",
  "clientPhotos.caption": "Photo description",
  "clientPhotos.date": "Date taken (optional)",
  "clientPhotos.permission": "I have permission to store this photo in the private client record.",
  "clientPhotos.preview": "Photo preview",
  "clientPhotos.fileError":
    "Choose a valid JPEG, PNG or WebP photo up to 15 MiB and a description of 1–300 characters. Try a smaller image if it cannot be processed.",
  "clientPhotos.changed":
    "Photo details changed. Reload before saving or removing it; your draft is still here.",
  "clientPhotos.reload": "Reload photo details",
  "clientPhotos.save": "Save photo",
  "clientPhotos.saved": "Private photo saved",
  "clientPhotos.removed": "Private photo removed",
  "clientPhotos.remove": "Remove photo",
  "clientPhotos.removeTitle": "Permanently remove this photo?",
  "clientPhotos.removeBody":
    "The stored image will be erased from the active database. Existing backups follow the salon's retention policy. This cannot be undone here.",
  "clientPhotos.removeConfirm": "Permanently remove photo",
} as const;
export const clientPhotosEsES: Record<keyof typeof clientPhotosEn, string> = {
  "clientPhotos.title": "Fotos privadas",
  "clientPhotos.add": "Añadir foto privada",
  "clientPhotos.details": "Detalles de la foto",
  "clientPhotos.description":
    "Ficha privada. Las fotos son visibles para el equipo con acceso al directorio de clientes.",
  "clientPhotos.private":
    "{count} de {limit} fotos. Estas imágenes quedan fuera del portafolio público.",
  "clientPhotos.empty": "Todavía no hay fotos privadas.",
  "clientPhotos.capacity":
    "El espacio para fotos está lleno. Puedes guardar hasta 20 fotos por cliente y 2.000 en el salón. Elimina las que ya no necesites antes de añadir otras.",
  "clientPhotos.open": "Abrir foto: {caption}",
  "clientPhotos.file": "Elegir foto",
  "clientPhotos.formats":
    "JPEG, PNG o WebP de hasta 15 MiB. Las fotos se redimensionan y se eliminan los metadatos de ubicación antes de guardarlas. Solo se guarda la imagen fija que se ve en la vista previa.",
  "clientPhotos.caption": "Descripción de la foto",
  "clientPhotos.date": "Fecha de la foto (opcional)",
  "clientPhotos.permission": "Tengo permiso para guardar esta foto en la ficha privada.",
  "clientPhotos.preview": "Vista previa de la foto",
  "clientPhotos.fileError":
    "Elige una foto JPEG, PNG o WebP válida de hasta 15 MiB y una descripción de 1 a 300 caracteres. Prueba con una imagen más pequeña si no se puede procesar.",
  "clientPhotos.changed":
    "Los detalles de la foto han cambiado. Recarga antes de guardarla o eliminarla; tu borrador sigue aquí.",
  "clientPhotos.reload": "Recargar detalles de la foto",
  "clientPhotos.save": "Guardar foto",
  "clientPhotos.saved": "Foto privada guardada",
  "clientPhotos.removed": "Foto privada eliminada",
  "clientPhotos.remove": "Eliminar foto",
  "clientPhotos.removeTitle": "¿Eliminar esta foto de forma permanente?",
  "clientPhotos.removeBody":
    "La imagen guardada se borrará de la base de datos activa. Las copias de seguridad siguen la política de conservación del salón. No se puede deshacer desde aquí.",
  "clientPhotos.removeConfirm": "Eliminar foto permanentemente",
};

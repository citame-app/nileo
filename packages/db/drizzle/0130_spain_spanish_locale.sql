-- Spanish messages are now written for Spain: move stored preferences to the new code.
UPDATE client_profile SET locale = 'es-ES' WHERE locale = 'es-AR';

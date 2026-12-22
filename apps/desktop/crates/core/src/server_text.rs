//! Spanish wording for the plain English reasons the server and the local
//! store give when they turn a change down.

use crate::error::CoreError;
use crate::i18n::Locale;

/// The reason given when cash is charged with the till closed.
pub const REGISTER_CLOSED: &str = "Open the cash register before recording cash movements";

/// What to show for `reason`: the known wording, or a general request to
/// review the change. English readers get the reason itself.
pub fn reason(locale: Locale, reason: &str) -> String {
    match locale {
        Locale::En => reason.to_owned(),
        Locale::Es => spanish(reason)
            .unwrap_or("No se ha podido guardar el cambio. Revisa los datos y vuelve a intentarlo")
            .to_owned(),
    }
}

/// [`reason`] for a change the local store refused.
pub fn local(locale: Locale, error: &CoreError) -> String {
    let text = error.to_string();
    match locale {
        Locale::En => text,
        Locale::Es => reason(locale, &text),
    }
}

fn spanish(reason: &str) -> Option<&'static str> {
    Some(match reason {
        // Till.
        REGISTER_CLOSED => "Abre la caja antes de cobrar en efectivo",
        "Cash session not found" => "No se ha encontrado esta caja",
        "This professional already has an open cash drawer" => {
            "Este perfil ya tiene una caja abierta"
        }
        "This opening request has already been used" => "Esta apertura de caja ya se ha registrado",
        "Cash register reopened. Review the register again" => {
            "La caja se ha vuelto a abrir. Revísala de nuevo"
        }
        "A closed cash count cannot be changed" => {
            "El recuento de una caja cerrada no se puede cambiar"
        }
        "Cash movements changed. Review the register again" => {
            "Han cambiado los movimientos de caja. Revísala de nuevo"
        }
        "Cash movement already recorded in another drawer" => {
            "Este movimiento ya consta en otra caja"
        }
        "The reviewed cash register has already closed" => "Esta caja ya está cerrada",
        "Cash movement exceeds the available register balance or limit" => {
            "El importe supera el efectivo disponible o el límite de la caja"
        }
        "The register balance exceeds its supported cash limit" => {
            "La caja superaría el límite de efectivo"
        }
        "The register does not contain enough cash for this refund" => {
            "No hay suficiente efectivo en la caja para esta devolución"
        }
        // Receipts and payments.
        "Checkout not found" => "No se ha encontrado este recibo",
        "Payment not found" => "No se ha encontrado este pago",
        "Payment method not found" | "Unknown payment method" => "Esta forma de pago ya no existe",
        "Wait for the terminal or cancel its charge first" => {
            "Espera al terminal o cancela antes el importe enviado"
        }
        "The address must be a public https address without user or password" => {
            "Escribe una dirección https pública, sin usuario ni contraseña"
        }
        "This payment method has no terminal" => {
            "Esta forma de pago ya no tiene terminal conectado"
        }
        "The terminal collected a different amount" => "El terminal ha cobrado un importe distinto",
        "This payment method is disabled" => "Esta forma de pago está desactivada",
        "Payment exceeds the balance or another payment is unresolved" => {
            "El importe supera el saldo pendiente o hay otro pago sin resolver"
        }
        "The salon must set the final service price before payment" => {
            "Fija el precio final del servicio antes de cobrar"
        }
        "Reconcile the imported price, payment or invoice before collecting this appointment" => {
            "Revisa el precio o el pago importado antes de cobrar esta cita"
        }
        "Collect only the verified Booksy balance in money" => {
            "El saldo de Booksy solo se puede cobrar con dinero"
        }
        "The original Booksy balance needs review" => "Revisa el saldo original de Booksy",
        "This online payment method is not configured" => {
            "Esta forma de pago en línea no está configurada"
        }
        "The payment provider could not open the payment" => {
            "La pasarela no ha podido iniciar el pago. Vuelve a intentarlo"
        }
        "This receipt cannot be revised" | "Only appointment receipts can be revised" => {
            "Este recibo ya no se puede modificar"
        }
        "The receipt was already replaced; reload it" => {
            "Este recibo ya se ha modificado en otro dispositivo. Vuelve a abrirlo"
        }
        "This visit has nothing to collect" => "Esta visita no tiene nada pendiente de cobro",
        "Only booked services can change their price" => {
            "Solo se puede cambiar el precio de los servicios reservados"
        }
        "Only unpaid checkouts without unresolved payment attempts can be voided" => {
            "Solo se pueden anular recibos sin pagos registrados ni pendientes"
        }
        "Cancel the appointment to release its deposit hold" => {
            "Cancela la cita para liberar la señal retenida"
        }
        "Cancelled appointments cannot be checked out" => "Una cita cancelada no se puede cobrar",
        "Appointment not found" => "No se ha encontrado esta cita",
        "Tips are turned off for this salon" => "Las propinas están desactivadas en este centro",
        "Invalid checkout total or discount" => "El total o el descuento no es válido",
        "Custom items need a description and amount" => {
            "Las líneas libres necesitan descripción e importe"
        }
        "Set the final service amounts before applying a manual discount" => {
            "Fija los precios finales antes de aplicar un descuento"
        }
        "Service not found" => "Este servicio ya no está disponible",
        "Product not found" => "Este producto ya no está disponible",
        "Catalog price changed. Review the item again."
        | "Catalog price is no longer available" => {
            "El precio del catálogo ha cambiado. Revisa la línea"
        }
        "Product is inactive or has insufficient available stock" => {
            "No hay existencias suficientes de este producto"
        }
        "Active staff member not found" | "Professional not found" => {
            "Este perfil profesional ya no está disponible"
        }
        "Staff can only attribute sales to themselves" => {
            "Solo puedes registrar ventas a tu nombre"
        }
        "Review the surviving client before creating a sale" => {
            "Esta ficha se ha unido a otra. Elige la ficha actual"
        }
        "Gift card is invalid, expired or has insufficient available value" => {
            "La tarjeta regalo no es válida, ha caducado o no tiene saldo suficiente"
        }
        "Restricted gift card payments exceed the eligible service amount" => {
            "La tarjeta regalo no cubre este importe de servicios"
        }
        "A gift card cannot buy another gift card" => {
            "Una tarjeta regalo no puede pagar otra tarjeta regalo"
        }
        "Receipt prices changed; reload before setting final amounts" => {
            "Han cambiado los precios del recibo. Revísalo de nuevo"
        }
        "The final price cannot be below the advertised minimum" => {
            "El precio final no puede ser inferior al mínimo anunciado"
        }
        // Refunds and returns.
        "Only captured payments can be refunded" => "Solo se pueden devolver pagos ya cobrados",
        "Refund exceeds the captured amount" => "La devolución supera el importe cobrado",
        "Online refunds are not configured" => "Las devoluciones en línea no están configuradas",
        "The bank refund is still in flight" => "El banco todavía está tramitando la devolución",
        "Refund not found" => "No se ha encontrado esta devolución",
        "The refund was cancelled" => "Esta devolución se ha cancelado",
        "Only fulfilled product sales can be returned" => {
            "Solo se pueden devolver productos ya entregados"
        }
        "Return exceeds the originally sold quantity" => "La devolución supera la cantidad vendida",
        "Product sale line not found" => "No se ha encontrado esta línea de venta",
        // Shifts and time blocks.
        "Choose target dates from today through the next two years" => {
            "Elige fechas entre hoy y los próximos dos años"
        }
        "Choose at least one date" => "Elige al menos una fecha",
        "Choose source dates within two years of today" => {
            "Elige fechas de origen a menos de dos años de hoy"
        }
        "Review a smaller date window with fewer scheduled records" => {
            "Revisa menos fechas de una vez"
        }
        "The schedule or affected bookings changed; review the dates again" => {
            "Han cambiado el horario o las citas. Revisa las fechas de nuevo"
        }
        // Client details kept on this computer.
        "Enter a valid email address" => "Escribe un correo válido",
        "The client directory is unavailable" => "Las fichas de clientes no están disponibles",
        "a client needs a name" => "Escribe el nombre",
        "A phone number needs at least 3 characters" => {
            "El teléfono necesita al menos 3 caracteres"
        }
        "Wait for this contact to sync before editing it again"
        | "this client has not finished syncing" => {
            "Esta ficha aún se está sincronizando. Vuelve a intentarlo en un momento"
        }
        "The contact changed. Reopen its latest version." => {
            "La ficha ha cambiado. Ábrela de nuevo para ver la última versión"
        }
        "This contact email is read-only" => "Este correo no se puede cambiar",
        // Care records.
        "The phototype must be between I and VI" => "El fototipo debe estar entre I y VI",
        "The precautions are too long" => "Las precauciones son demasiado largas",
        "The point is outside the body" => "Marca un punto dentro del cuerpo",
        "Write a short description" => "Escribe una descripción breve",
        "The details are too long" => "Los detalles son demasiado largos",
        "The filter must be between 400 and 1200 nm" => "El filtro debe estar entre 400 y 1200 nm",
        "The fluence must be between 0.1 and 60 J/cm²" => {
            "La fluencia debe estar entre 0,1 y 60 J/cm²"
        }
        "The pulse must be between 0.1 and 200 ms" => "El pulso debe estar entre 0,1 y 200 ms",
        "Too many shots" => "El número de disparos es demasiado alto",
        "The interval must be between 1 and 52 weeks" => {
            "El intervalo debe estar entre 1 y 52 semanas"
        }
        "The notes are too long" => "Las notas son demasiado largas",
        "This account cannot change care records" => {
            "Tu cuenta no puede cambiar las fichas de cuidados"
        }
        "This client has too many body notes" => {
            "Esta ficha ya tiene el máximo de notas corporales"
        }
        "This client has too many IPL sessions" => {
            "Esta ficha ya tiene el máximo de sesiones de IPL"
        }
        // Backups.
        "The backup was made by a different version of Nileo" => {
            "La copia se hizo con otra versión de Nileo"
        }
        "This replica is not saved on disk" => "Estos datos no están guardados en el disco",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spanish_never_shows_the_english_reason() {
        let known = REGISTER_CLOSED;
        assert_eq!(
            reason(Locale::Es, known),
            "Abre la caja antes de cobrar en efectivo"
        );
        assert_eq!(reason(Locale::En, known), known);
        assert!(reason(Locale::Es, "Something new").starts_with("No se ha podido"));
        assert_eq!(
            local(Locale::Es, &CoreError::Invalid("Too many shots".into())),
            "El número de disparos es demasiado alto"
        );
    }
}

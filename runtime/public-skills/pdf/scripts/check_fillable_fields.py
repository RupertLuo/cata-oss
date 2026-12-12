# Boundary: pdf skill private PDF helper.
# Owns optional local PDF form/validation operations for that skill; does not own Catalyst document runtime or shared product tools.
import sys
from pypdf import PdfReader




reader = PdfReader(sys.argv[1])
if (reader.get_fields()):
    print("This PDF has fillable form fields")
else:
    print("This PDF does not have fillable form fields; you will need to visually determine where to enter data")
